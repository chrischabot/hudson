import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import * as Virtualizer from "@effect/ui/Virtualizer";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { renderIcon } from "./icons.ts";
import { Sheet } from "./overlays.ts";
import { Button } from "./primitives.ts";
import { LAYOUT_TOKENS } from "./tokens.ts";

type SplitAxis = "horizontal" | "vertical";
type SplitRole = "inspector" | "bottom";
type LayoutDirection = "ltr" | "rtl";

const splitCfg = (role: SplitRole, minSecondaryPx: number, minPrimaryPx: number) => ({
	axis: (role === "inspector" ? "horizontal" : "vertical") as SplitAxis,
	role,
	minSecondaryPx,
	minPrimaryPx,
	maxSecondaryRatio: 0.7,
	handleSizePx: Number(LAYOUT_TOKENS.baizeBoundaryWidthPx),
	keyboardStepPx: 16,
});

type SplitPanelConfig = ReturnType<typeof splitCfg>;

export const SPLIT_PANEL_DEFAULTS: Readonly<Record<SplitRole, SplitPanelConfig>> = {
	inspector: splitCfg("inspector", 360, 360),
	bottom: splitCfg("bottom", 120, 240),
};

interface SplitBounds {
	readonly availablePx: number;
	readonly minPx: number;
	readonly maxPx: number;
	readonly exceedsCapacity: boolean;
}

export interface SplitPanelState {
	readonly committedSizePx: number;
	readonly renderedSizePx: number;
	readonly collapsed: boolean;
	readonly collapsedBySpace: boolean;
	readonly bounds: SplitBounds;
}

function computeSplitBounds(containerSizePx: number, config: SplitPanelConfig) {
	const availablePx = Math.max(0, containerSizePx - config.handleSizePx);
	const rawMaxPx = Math.max(
		0,
		Math.min(
			Math.floor(availablePx * config.maxSecondaryRatio),
			Math.max(0, availablePx - config.minPrimaryPx),
		),
	);
	const exceedsCapacity =
		availablePx < config.minPrimaryPx + config.minSecondaryPx || rawMaxPx < config.minSecondaryPx;
	return {
		availablePx,
		minPx: config.minSecondaryPx,
		maxPx: exceedsCapacity ? 0 : rawMaxPx,
		exceedsCapacity,
	};
}

const clampPx = (value: number, min: number, max: number) =>
	Math.max(min, Math.min(max, Math.round(value)));

const panelStateFrom = (
	committedSizePx: number,
	containerSizePx: number,
	config: SplitPanelConfig,
	collapsed = false,
): SplitPanelState => {
	const bounds = computeSplitBounds(containerSizePx, config);
	const collapsedBySpace = bounds.exceedsCapacity;
	return {
		committedSizePx,
		renderedSizePx:
			collapsed || collapsedBySpace ? 0 : clampPx(committedSizePx, bounds.minPx, bounds.maxPx),
		collapsed,
		collapsedBySpace,
		bounds,
	};
};

export const createSplitPanelState = panelStateFrom;

export const reconcileSplitViewport = (
	state: SplitPanelState,
	containerSizePx: number,
	config: SplitPanelConfig,
): SplitPanelState =>
	panelStateFrom(state.committedSizePx, containerSizePx, config, state.collapsed);

export function commitSplitUserResize(
	state: SplitPanelState,
	requestedSizePx: number,
	containerSizePx: number,
	config: SplitPanelConfig,
): SplitPanelState {
	const bounds = computeSplitBounds(containerSizePx, config);
	if (bounds.exceedsCapacity)
		return { ...state, renderedSizePx: 0, collapsedBySpace: true, bounds };
	const clamped = clampPx(requestedSizePx, bounds.minPx, bounds.maxPx);
	return {
		committedSizePx: clamped,
		renderedSizePx: clamped,
		collapsed: false,
		collapsedBySpace: false,
		bounds,
	};
}

export function handleSplitKeydown(
	state: SplitPanelState,
	key: string,
	containerSizePx: number,
	config: SplitPanelConfig,
	direction: LayoutDirection = "ltr",
): { readonly state: SplitPanelState; readonly handled: boolean } {
	const bounds = computeSplitBounds(containerSizePx, config);
	if (bounds.exceedsCapacity)
		return {
			handled: false,
			state: { ...state, renderedSizePx: 0, collapsedBySpace: true, bounds },
		};
	if (key === "Enter")
		return {
			handled: true,
			state: panelStateFrom(state.committedSizePx, containerSizePx, config, !state.collapsed),
		};
	if (key === "Home")
		return {
			handled: true,
			state: commitSplitUserResize(state, bounds.minPx, containerSizePx, config),
		};
	if (key === "End")
		return {
			handled: true,
			state: commitSplitUserResize(state, bounds.maxPx, containerSizePx, config),
		};
	const step = config.keyboardStepPx;
	const base = state.collapsed ? bounds.minPx : state.renderedSizePx;
	const dirSign = direction === "rtl" ? -1 : 1;
	const delta =
		config.axis === "horizontal"
			? key === "ArrowLeft"
				? step * dirSign
				: key === "ArrowRight"
					? -step * dirSign
					: 0
			: key === "ArrowUp"
				? step
				: key === "ArrowDown"
					? -step
					: 0;
	return delta === 0
		? { handled: false, state }
		: { handled: true, state: commitSplitUserResize(state, base + delta, containerSizePx, config) };
}

type SplitPanelMountEvent =
	| { readonly kind: "drag"; readonly requestedSizePx: number; readonly containerSizePx: number }
	| { readonly kind: "container-resize"; readonly containerSizePx: number };

function attachResizeShield(doc: Document, cursor: "col-resize" | "row-resize"): () => void {
	const shield = doc.createElement("div");
	shield.className = "hudson-resize-shield";
	shield.setAttribute("data-slot", "resize-shield");
	Object.assign(shield.style, { position: "fixed", inset: "0", zIndex: "9999", cursor });
	doc.body?.appendChild(shield);
	if (doc.body) doc.body.dataset.resizing = "true";
	return () => {
		shield.remove();
		if (doc.body) delete doc.body.dataset.resizing;
	};
}

function mountPointerDrag(
	node: HTMLElement,
	cursor: "col-resize" | "row-resize",
	handlers: {
		readonly onStart: (e: PointerEvent) => boolean | undefined;
		readonly onMove: (e: PointerEvent) => void;
		readonly onEnd: (e: PointerEvent) => void;
	},
	setup?: (signal: AbortSignal) => (() => void) | undefined,
) {
	return Effect.acquireRelease(
		Effect.sync(() => {
			const abort = new AbortController();
			let activeId: number | null = null;
			let removeShield: (() => void) | null = null;
			const clearShield = () => {
				removeShield?.();
				removeShield = null;
			};
			const end = (e: PointerEvent) => {
				if (activeId === null || e.pointerId !== activeId) return;
				activeId = null;
				clearShield();
				handlers.onEnd(e);
				try {
					if (typeof node.releasePointerCapture === "function")
						node.releasePointerCapture(e.pointerId);
				} catch {}
			};
			node.addEventListener(
				"pointerdown",
				(e) => {
					if (e.button !== 0 || e.isPrimary === false || activeId !== null) return;
					if (handlers.onStart(e) === false) return;
					activeId = e.pointerId;
					removeShield = attachResizeShield(node.ownerDocument, cursor);
					try {
						node.setPointerCapture(e.pointerId);
					} catch {}
				},
				{ signal: abort.signal },
			);
			node.addEventListener(
				"pointermove",
				(e) => {
					if (activeId !== null && e.pointerId === activeId) handlers.onMove(e);
				},
				{ signal: abort.signal },
			);
			for (const ev of ["pointerup", "pointercancel", "lostpointercapture"] as const)
				node.addEventListener(ev, end, { signal: abort.signal });
			const extraCleanup = setup?.(abort.signal);
			return () => {
				abort.abort();
				extraCleanup?.();
				clearShield();
			};
		}),
		(cleanup) => Effect.sync(cleanup),
	);
}

const sepAttrs = (
	label: string,
	orientation: "horizontal" | "vertical",
	min: number,
	max: number,
	now: number,
	slot: string,
	tabindex: "0" | "-1" = "0",
) =>
	({
		role: "separator",
		tabindex,
		"aria-orientation": orientation,
		"aria-label": label,
		"aria-valuemin": String(min),
		"aria-valuemax": String(max),
		"aria-valuenow": String(now),
		"data-slot": slot,
	}) as const;

const trackChanges = <A>(changes: Stream.Stream<A>, apply: (next: A) => void) =>
	Stream.runForEach(changes, (next) => Effect.sync(() => apply(next))).pipe(Effect.forkScoped);

const NAV_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter"];
const H_KEYS = ["ArrowLeft", "ArrowRight", "Home", "End"];
const onNavKeys = <Msg, R, Node, Tag extends string>(
	el: Html.Element<Msg, R, Html.Events, Node, Tag>,
	keys: readonly string[],
	fn?: (k: string) => Msg,
): Html.Element<Msg, R, Html.Events, Node, Tag> =>
	fn
		? el.on("keydown", ({ key }) => (keys.includes(key) ? fn(key) : undefined), {
				preventDefault: true,
			})
		: el;

const PANE_COLLAPSE_DISTANCE_PX = 100;

const SplitPanelResizeMount = Mount.makeStream(
	"HudsonSplitPanelResize",
	{
		args: {
			axis: Schema.Literals(["horizontal", "vertical"]),
			direction: Schema.Literals(["ltr", "rtl"]),
			commitOnRelease: Schema.optional(Schema.Boolean),
			handleTrackPx: Schema.optional(Schema.Number),
			minSecondaryPx: Schema.optional(Schema.Number),
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<SplitPanelMountEvent>((queue) =>
			Effect.gen(function* () {
				let cfg = args;
				let startPos = 0;
				let startSize = 0;
				let lastReq = 0;
				let lastContainer = 0;
				let lastObs = -1;
				const box = node.closest<HTMLElement>('[data-slot="split-panel"]') ?? node.parentElement;
				const isH = () => cfg.axis === "horizontal";
				const minSec = () => cfg.minSecondaryPx ?? 240;
				const measure = () => {
					if (!box) return 0;
					const r = box.getBoundingClientRect();
					return Math.round(isH() ? r.width || box.clientWidth : r.height || box.clientHeight);
				};
				const paintDom = (req: number) => {
					if (!box) return;
					const track =
						req <= minSec() - PANE_COLLAPSE_DISTANCE_PX ? "0px" : `${Math.max(minSec(), req)}px`;
					const val = `minmax(0, 1fr) ${cfg.handleTrackPx ?? 2}px ${track}`;
					box.style[isH() ? "gridTemplateColumns" : "gridTemplateRows"] = val;
				};
				yield* mountPointerDrag(
					node,
					isH() ? "col-resize" : "row-resize",
					{
						onStart: (e) => {
							startPos = isH() ? e.clientX : e.clientY;
							startSize =
								node.dataset.collapsed === "true" ? 0 : Number(node.getAttribute("aria-valuenow"));
							lastReq = startSize;
							lastContainer = measure();
							node.setAttribute("data-dragging", "true");
							return true;
						},
						onMove: (e) => {
							if (!box) return;
							lastContainer = measure();
							const travel = (isH() ? e.clientX : e.clientY) - startPos;
							lastReq = Math.round(
								startSize + (isH() && cfg.direction === "rtl" ? travel : -travel),
							);
							paintDom(lastReq);
							if (cfg.commitOnRelease !== true)
								Queue.offerUnsafe(queue, {
									kind: "drag",
									requestedSizePx: lastReq,
									containerSizePx: lastContainer,
								});
						},
						onEnd: () => {
							node.removeAttribute("data-dragging");
							if (cfg.commitOnRelease === true && lastContainer > 0) {
								const req = lastReq <= minSec() - PANE_COLLAPSE_DISTANCE_PX ? 0 : lastReq;
								Queue.offerUnsafe(queue, {
									kind: "drag",
									requestedSizePx: req,
									containerSizePx: lastContainer,
								});
							}
						},
					},
					() => {
						const RO = node.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
						if (typeof RO !== "function" || !box) return undefined;
						const obs = new RO((entries) => {
							const rect = entries[0]?.contentRect;
							const next = rect
								? Math.round(isH() ? rect.width || measure() : rect.height || measure())
								: measure();
							if (next > 0 && next !== lastObs) {
								lastObs = next;
								Queue.offerUnsafe(queue, { kind: "container-resize", containerSizePx: next });
							}
						});
						obs.observe(box);
						return () => obs.disconnect();
					},
				);
				yield* trackChanges(changes, (next) => {
					cfg = next;
				});
			}),
		),
);

export function ResizableSplitPanel<Msg, R1, R2>(
	h: Html.H<Msg>,
	props: {
		readonly role: SplitRole;
		readonly state: SplitPanelState;
		readonly config?: SplitPanelConfig | undefined;
		readonly direction?: LayoutDirection | undefined;
		readonly commitOnRelease?: boolean | undefined;
		readonly handleLabel?: string | undefined;
		readonly className?: string | undefined;
		readonly primary: View.Content<Msg, R1>;
		readonly secondary: View.Content<Msg, R2>;
		readonly onKeyResize?: ((key: string) => Msg) | undefined;
		readonly onPointerResize?:
			| ((requestedSizePx: number, containerSizePx: number) => Msg)
			| undefined;
		readonly onContainerResize?: ((containerSizePx: number) => Msg) | undefined;
	},
) {
	const config = props.config ?? SPLIT_PANEL_DEFAULTS[props.role];
	const { onKeyResize, onPointerResize, onContainerResize } = props;
	const effectiveCollapsed = props.state.collapsed || props.state.collapsedBySpace;
	const secondaryTrack = effectiveCollapsed ? "0px" : `${props.state.renderedSizePx}px`;
	const track = `minmax(0, 1fr) ${config.handleSizePx}px ${secondaryTrack}`;
	const gridStyle =
		config.axis === "horizontal"
			? { display: "grid", "grid-template-columns": track }
			: { display: "grid", "grid-template-rows": track };

	const handle = onNavKeys(
		h.div
			.attrs({
				...sepAttrs(
					props.handleLabel ?? `Resize ${props.role} panel`,
					config.axis === "horizontal" ? "vertical" : "horizontal",
					props.state.bounds.minPx,
					props.state.bounds.maxPx,
					props.state.renderedSizePx,
					"split-handle",
					config.handleSizePx === 0 ? "-1" : "0",
				),
				...(config.handleSizePx === 0 ? { "data-inactive": "" } : {}),
				"data-baize-door": "",
				"data-collapsed": effectiveCollapsed ? "true" : "false",
				"data-space-collapsed": props.state.collapsedBySpace ? "true" : "false",
			})
			.onMount(
				SplitPanelResizeMount({
					axis: config.axis,
					direction: props.direction ?? "ltr",
					commitOnRelease: props.commitOnRelease,
					handleTrackPx: config.handleSizePx,
					minSecondaryPx: config.minSecondaryPx,
				}).pipe(
					Mount.map((ev) =>
						ev.kind === "drag"
							? onPointerResize
								? onPointerResize(ev.requestedSizePx, ev.containerSizePx)
								: Component.noop
							: onContainerResize
								? onContainerResize(ev.containerSizePx)
								: Component.noop,
					),
				),
			),
		NAV_KEYS,
		onKeyResize,
	);
	return h.div
		.class("hudson-split-panel", props.className)
		.attrs({
			"data-slot": "split-panel",
			"data-role": props.role,
			"data-axis": config.axis,
			"data-space-collapsed": props.state.collapsedBySpace ? "true" : "false",
			...(props.direction !== undefined ? { dir: props.direction } : {}),
		})
		.style(gridStyle)
		.children(
			h.div.attr("data-slot", "split-primary").children(props.primary),
			handle,
			h.div
				.attrs({ "data-slot": "split-secondary", ...(effectiveCollapsed ? { hidden: "" } : {}) })
				.children(effectiveCollapsed ? null : props.secondary),
		);
}

const SIDEBAR_MIN_WIDTH_PX = LAYOUT_TOKENS.sidebarMinWidthPx;
const SIDEBAR_MAX_WIDTH_PX = LAYOUT_TOKENS.sidebarMaxWidthPx;
export const SIDEBAR_MAIN_FLOOR_PX = 640;
const SIDEBAR_KEYBOARD_STEP_PX = 16;

type SidebarMode = "compact-sheet" | "overlay" | "reserved";

export interface SidebarState {
	readonly open: boolean;
	readonly mode: SidebarMode;
	readonly committedWidthPx: number;
	readonly renderedWidthPx: number;
	readonly reservedGridTrackPx: number;
	readonly maxAllowedWidthPx: number;
	readonly resizing: boolean;
	readonly preResizeWidthPx: number | null;
}

export const resolveSidebarMode = (viewportWidthPx: number): SidebarMode =>
	viewportWidthPx < LAYOUT_TOKENS.compactSheetBreakpointPx
		? "compact-sheet"
		: viewportWidthPx <= LAYOUT_TOKENS.sidebarOverlayBreakpointPx
			? "overlay"
			: "reserved";

export const resolveInspectorDockOpen = (currentOpen: boolean, mainWidthPx: number): boolean =>
	mainWidthPx < LAYOUT_TOKENS.inspectorDockHidePx
		? false
		: mainWidthPx >= LAYOUT_TOKENS.inspectorDockShowPx
			? true
			: currentOpen;

const computeSidebarMaxWidth = (viewportWidthPx: number, mainFloorPx = SIDEBAR_MAIN_FLOOR_PX) =>
	Math.min(SIDEBAR_MAX_WIDTH_PX, Math.max(SIDEBAR_MIN_WIDTH_PX, viewportWidthPx - mainFloorPx));

export function createSidebarState(options: {
	readonly open: boolean;
	readonly viewportWidthPx: number;
	readonly committedWidthPx?: number | undefined;
	readonly mainFloorPx?: number | undefined;
}): SidebarState {
	const mode = resolveSidebarMode(options.viewportWidthPx);
	const committedWidthPx = clampPx(
		options.committedWidthPx ?? LAYOUT_TOKENS.sidebarDefaultWidthPx,
		SIDEBAR_MIN_WIDTH_PX,
		SIDEBAR_MAX_WIDTH_PX,
	);
	const maxAllowedWidthPx = computeSidebarMaxWidth(options.viewportWidthPx, options.mainFloorPx);
	const renderedWidthPx = clampPx(committedWidthPx, SIDEBAR_MIN_WIDTH_PX, maxAllowedWidthPx);
	return {
		open: options.open,
		mode,
		committedWidthPx,
		renderedWidthPx,
		reservedGridTrackPx: mode === "reserved" && options.open ? renderedWidthPx : 0,
		maxAllowedWidthPx,
		resizing: false,
		preResizeWidthPx: null,
	};
}

export function reconcileSidebarViewport(
	state: SidebarState,
	viewportWidthPx: number,
	mainFloorPx: number = SIDEBAR_MAIN_FLOOR_PX,
): SidebarState {
	const mode = resolveSidebarMode(viewportWidthPx);
	const open = mode === state.mode ? state.open : mode === "reserved";
	const maxAllowedWidthPx = computeSidebarMaxWidth(viewportWidthPx, mainFloorPx);
	const renderedWidthPx = clampPx(state.committedWidthPx, SIDEBAR_MIN_WIDTH_PX, maxAllowedWidthPx);
	return {
		...state,
		open,
		mode,
		renderedWidthPx,
		reservedGridTrackPx: mode === "reserved" && open ? renderedWidthPx : 0,
		maxAllowedWidthPx,
	};
}

export function commitSidebarWidth(
	state: SidebarState,
	requestedWidthPx: number,
	viewportWidthPx: number,
	mainFloorPx: number = SIDEBAR_MAIN_FLOOR_PX,
): SidebarState {
	const maxAllowedWidthPx = computeSidebarMaxWidth(viewportWidthPx, mainFloorPx);
	const nextWidth = clampPx(requestedWidthPx, SIDEBAR_MIN_WIDTH_PX, maxAllowedWidthPx);
	return {
		...state,
		committedWidthPx: nextWidth,
		renderedWidthPx: nextWidth,
		reservedGridTrackPx: state.mode === "reserved" && state.open ? nextWidth : 0,
		maxAllowedWidthPx,
	};
}

export function handleSidebarResizeKeydown(
	state: SidebarState,
	key: string,
	viewportWidthPx: number,
	direction: LayoutDirection = "ltr",
	mainFloorPx: number = SIDEBAR_MAIN_FLOOR_PX,
): { readonly state: SidebarState; readonly handled: boolean } {
	const maxAllowed = computeSidebarMaxWidth(viewportWidthPx, mainFloorPx);
	if (key === "Escape") {
		if (state.resizing && state.preResizeWidthPx !== null) {
			const restored = clampPx(state.preResizeWidthPx, SIDEBAR_MIN_WIDTH_PX, maxAllowed);
			return {
				handled: true,
				state: {
					...state,
					committedWidthPx: state.preResizeWidthPx,
					renderedWidthPx: restored,
					reservedGridTrackPx: state.mode === "reserved" && state.open ? restored : 0,
					resizing: false,
					preResizeWidthPx: null,
				},
			};
		}
		return state.mode === "overlay" && state.open
			? { handled: true, state: { ...state, open: false, reservedGridTrackPx: 0 } }
			: { handled: false, state };
	}
	const stepResize = (targetWidth: number) => ({
		handled: true,
		state: {
			...commitSidebarWidth(state, targetWidth, viewportWidthPx, mainFloorPx),
			resizing: true,
			preResizeWidthPx: state.preResizeWidthPx ?? state.committedWidthPx,
		},
	});
	if (key === "Home" || key === "End")
		return stepResize(key === "Home" ? SIDEBAR_MIN_WIDTH_PX : maxAllowed);
	if (key === "ArrowRight" || key === "ArrowLeft")
		return stepResize(
			state.renderedWidthPx +
				(key === "ArrowRight" ? 1 : -1) * (direction === "rtl" ? -1 : 1) * SIDEBAR_KEYBOARD_STEP_PX,
		);
	return { handled: false, state };
}

const SidebarResizeMount = Mount.makeStream(
	"HudsonSidebarResize",
	{
		args: {
			direction: Schema.Literals(["ltr", "rtl"]),
			widthPx: Schema.Number,
			maxPx: Schema.Number,
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<number>((queue) =>
			Effect.gen(function* () {
				let { direction, widthPx, maxPx } = args;
				let startX = 0;
				let startW = 0;
				let lastW = widthPx;
				const aside = node.closest<HTMLElement>('[data-slot="sidebar"]');
				const shell = node.closest<HTMLElement>('[data-slot="hudson-app-shell"]');
				const clampSidebar = (w: number) =>
					w <= SIDEBAR_MIN_WIDTH_PX - PANE_COLLAPSE_DISTANCE_PX
						? 0
						: clampPx(w, SIDEBAR_MIN_WIDTH_PX, maxPx);
				yield* mountPointerDrag(node, "col-resize", {
					onStart: (e) => {
						startX = e.clientX;
						startW = widthPx;
						lastW = startW;
						return true;
					},
					onMove: (e) => {
						lastW = Math.round(startW + (e.clientX - startX) * (direction === "rtl" ? -1 : 1));
						const clamped = clampSidebar(lastW);
						if (aside) aside.style.width = `${clamped}px`;
						if (shell)
							shell.style.gridTemplateColumns =
								clamped > 0 ? `${clamped}px minmax(0, 1fr)` : "minmax(0, 1fr)";
					},
					onEnd: () => Queue.offerUnsafe(queue, clampSidebar(lastW)),
				});
				yield* trackChanges(changes, (next) => {
					direction = next.direction;
					widthPx = next.widthPx;
					maxPx = next.maxPx;
				});
			}),
		),
);

const SidebarOverlayMount = Mount.makeStream(
	"HudsonSidebarOverlay",
	{ args: { active: Schema.Boolean } },
	(node: HTMLElement, args, changes) =>
		Stream.callback<"escape" | "outside-press">((queue) =>
			Effect.gen(function* () {
				let active = args.active;
				let previousFocus: HTMLElement | null = null;
				const doc = node.ownerDocument;
				const focusFallback = (el: HTMLElement | null) => {
					if (!el) return;
					if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
					el.focus();
				};
				const focusOverlay = () => {
					const cur = doc.activeElement;
					if (
						cur instanceof HTMLElement &&
						cur !== doc.body &&
						cur !== doc.documentElement &&
						!node.contains(cur)
					)
						previousFocus = cur;
					const first = node.querySelector<HTMLElement>(
						'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
					);
					if (first !== null) first.focus();
					else focusFallback(node);
				};
				const restoreFocus = () => {
					if (previousFocus?.isConnected) {
						previousFocus.focus();
						previousFocus = null;
						return;
					}
					previousFocus = null;
					focusFallback(doc.querySelector<HTMLElement>("main"));
				};
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						if (active) focusOverlay();
						const abort = new AbortController();
						doc.addEventListener(
							"keydown",
							(e) => {
								if (
									active &&
									e.key === "Escape" &&
									!e.defaultPrevented &&
									!e.isComposing &&
									e.keyCode !== 229
								)
									Queue.offerUnsafe(queue, "escape");
							},
							{ signal: abort.signal },
						);
						doc.addEventListener(
							"pointerdown",
							(e) => {
								if (active && !(e.target instanceof Node && node.contains(e.target)))
									Queue.offerUnsafe(queue, "outside-press");
							},
							{ capture: true, signal: abort.signal },
						);
						return () => {
							abort.abort();
							if (active) restoreFocus();
						};
					}),
					(cleanup) => Effect.sync(cleanup),
				);
				yield* trackChanges(changes, (next) => {
					const was = active;
					active = next.active;
					if (!was && active) focusOverlay();
					else if (was && !active) restoreFocus();
				});
			}),
		),
);

export function Sidebar<Msg, R = never>(
	h: Html.H<Msg>,
	props: {
		readonly key?: string | undefined;
		readonly state: SidebarState;
		readonly title?: string | undefined;
		readonly direction?: LayoutDirection | undefined;
		readonly railTooltipOpen?: boolean | undefined;
		readonly className?: string | undefined;
		readonly onOpenChange?: ((open: boolean) => Msg) | undefined;
		readonly onResizeKey?: ((key: string) => Msg) | undefined;
		readonly onPointerResize?: ((widthPx: number) => Msg) | undefined;
		readonly headerAction?: View.Content<Msg, R>;
		readonly onRailTooltipChange?: ((open: boolean) => Msg) | undefined;
		readonly children: View.Content<Msg, R>;
	},
) {
	const { onOpenChange, onResizeKey, title = "Hudson" } = props;
	if (props.state.mode === "compact-sheet") {
		return Sheet(h, {
			key: props.key ?? "sidebar-compact-sheet",
			open: props.state.open,
			side: "left",
			className: "hudson-directory-sheet",
			triggerLabel: "Open directory",
			triggerIcon: "sidebar",
			closeLabel: "Close directory",
			title,
			onOpenChange: onOpenChange !== undefined ? (open) => onOpenChange(open) : undefined,
			children: props.children,
		});
	}
	const collapsedRail = !props.state.open
		? h.div.attr("data-slot", "sidebar-rail").children(
				Button(h, {
					variant: "ghost",
					size: "icon",
					icon: "sidebar",
					ariaLabel: "Open directory",
					onPress: onOpenChange !== undefined ? onOpenChange(true) : undefined,
				}).attr("title", "Open directory"),
			)
		: null;
	const resizeHandle = onNavKeys(
		h.div
			.attrs(
				sepAttrs(
					"Resize sidebar",
					"vertical",
					SIDEBAR_MIN_WIDTH_PX,
					props.state.maxAllowedWidthPx,
					props.state.renderedWidthPx,
					"sidebar-resize-handle",
				),
			)
			.onMount(
				SidebarResizeMount({
					direction: props.direction ?? "ltr",
					widthPx: props.state.renderedWidthPx,
					maxPx: props.state.maxAllowedWidthPx,
				}).pipe(
					Mount.map((widthPx) =>
						widthPx === 0
							? onOpenChange
								? onOpenChange(false)
								: Component.noop
							: props.onPointerResize
								? props.onPointerResize(widthPx)
								: Component.noop,
					),
				),
			),
		[...H_KEYS, "Escape"],
		onResizeKey,
	);
	const sidebarContent = props.state.open
		? h.div.attr("data-slot", "sidebar-inner").children(
				h.div.attr("data-slot", "sidebar-header").children(
					h.span.attr("data-slot", "sidebar-wordmark").children(title),
					props.headerAction,
					onOpenChange !== undefined
						? Button(h, {
								variant: "ghost",
								size: "icon",
								icon: "sidebar",
								ariaLabel: "Close sidebar",
								onPress: onOpenChange(false),
							})
						: null,
				),
				h.div.attr("data-slot", "sidebar-content").children(props.children),
				props.state.mode === "reserved" ? resizeHandle : null,
			)
		: null;
	const renderAside = (
		mode: SidebarMode,
		open: boolean,
		reserved: number,
		style: Record<string, string>,
	) => {
		let aside = h.aside
			.class("hudson-sidebar", props.className)
			.attrs({
				"data-slot": "sidebar",
				"data-side": "left",
				"data-mode": mode,
				"data-sidebar-mode": mode,
				"data-open": open ? "true" : "false",
				"data-reserved-track": String(reserved),
				...(props.direction !== undefined ? { dir: props.direction } : {}),
			})
			.style(style);
		if (mode === "overlay")
			aside = aside.onMount(
				SidebarOverlayMount({ active: open }).pipe(
					Mount.map(() => (onOpenChange ? onOpenChange(false) : Component.noop)),
				),
			);
		return aside.children(collapsedRail, sidebarContent);
	};
	if (props.state.mode === "overlay") {
		const open = props.state.open;
		const px = `${props.state.renderedWidthPx}px`;
		const bd = open
			? h.div
					.attrs({
						"data-slot": "sidebar-overlay-backdrop",
						"data-sidebar-mode": "overlay",
						"aria-hidden": "true" as const,
					})
					.style({ position: "fixed", inset: "0", zIndex: "40" })
			: null;
		return h.div
			.attrs({
				"data-slot": "sidebar-overlay-host",
				"data-sidebar-mode": "overlay",
				"data-reserved-track": "0",
			})
			.style({ width: "0px" })
			.children(
				bd,
				renderAside(
					"overlay",
					open,
					0,
					open
						? { position: "fixed", top: "0", bottom: "0", left: "0", width: px, zIndex: "41" }
						: { width: "0px" },
				),
			);
	}
	return renderAside(props.state.mode, props.state.open, props.state.reservedGridTrackPx, {
		width: props.state.open ? `${props.state.renderedWidthPx}px` : "0px",
	});
}

const MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX = 8;
const MESSAGE_SCROLLER_PEEK_PX = 64;
const MESSAGE_SCROLLER_OVERSCAN = 8;
export const MESSAGE_SCROLLER_RESTORE_NEIGHBORS = 25;
export const MESSAGE_SCROLLER_HEIGHT_CACHE_MAX = 1000;
const MESSAGE_SCROLLER_SCROLL_KEYS = new Set([
	"ArrowDown",
	"ArrowUp",
	"End",
	"Home",
	"PageDown",
	"PageUp",
	" ",
]);

type MessageScrollerMode = "virtual" | "standard";
type ScrollAnchorMode =
	| "following-bottom"
	| "free-scrolling"
	| "anchored-to-message"
	| "settling-jump";

interface HeightCacheKey {
	readonly datasetGeneration: number;
	readonly rowKey: string;
	readonly rowRevision: number;
	readonly containerWidthBucket: number;
	readonly fontScale: number;
}

const serializeHeightCacheKey = (k: HeightCacheKey) =>
	`${k.datasetGeneration}|${k.rowKey}|${k.rowRevision}|${k.containerWidthBucket}|${k.fontScale}`;

export const widthBucketFor = (containerWidthPx: number, bucketSizePx = 16) =>
	Math.max(0, Math.floor(containerWidthPx / bucketSizePx) * bucketSizePx);

export function createRowHeightCache(maxEntries: number = MESSAGE_SCROLLER_HEIGHT_CACHE_MAX) {
	const map = new Map<string, number>();
	return {
		maxEntries,
		get: (key: HeightCacheKey) => {
			const k = serializeHeightCacheKey(key);
			const found = map.get(k);
			if (found === undefined) return undefined;
			map.delete(k);
			map.set(k, found);
			return found;
		},
		set: (key: HeightCacheKey, heightPx: number) => {
			const k = serializeHeightCacheKey(key);
			if (map.has(k)) map.delete(k);
			map.set(k, heightPx);
			while (map.size > maxEntries) {
				const oldest = map.keys().next();
				if (oldest.done) break;
				map.delete(oldest.value);
			}
		},
		has: (key: HeightCacheKey) => map.has(serializeHeightCacheKey(key)),
		size: () => map.size,
		clear: () => map.clear(),
	};
}

export interface ScrollerRowDescriptor {
	readonly key: string;
	readonly revision: number;
	readonly estimatedHeightPx?: number | undefined;
	readonly pinned?: boolean | undefined;
}
interface ScrollAnchorPosition {
	readonly rowKey: string;
	readonly rowIndex: number;
	readonly offsetWithinRowPx: number;
}
interface ScrollerGapSpacer {
	readonly afterRowIndex: number;
	readonly beforeRowIndex: number;
	readonly heightPx: number;
}
export interface MessageScrollerSnapshot {
	readonly mode: MessageScrollerMode;
	readonly anchorMode: ScrollAnchorMode;
	readonly scrollTop: number;
	readonly viewportHeightPx: number;
	readonly totalHeightPx: number;
	readonly anchor: ScrollAnchorPosition | null;
	readonly renderedIndices: readonly number[];
	readonly beforeSpacerPx: number;
	readonly gapSpacers: readonly ScrollerGapSpacer[];
	readonly afterSpacerPx: number;
	readonly automatedWritesHalted: boolean;
	readonly automatedWriteCount: number;
	readonly pendingRevealRowKey: string | null;
	readonly temporaryRevealRange: { readonly start: number; readonly end: number } | null;
}
export type UserScrollInterruptKind = "wheel" | "pointerdown" | "touchstart" | "keydown";

export function createMessageScrollerController(options: {
	readonly mode: MessageScrollerMode;
	readonly rows: readonly ScrollerRowDescriptor[];
	readonly viewportHeightPx: number;
	readonly containerWidthPx: number;
	readonly defaultItemHeightPx?: number | undefined;
	readonly datasetGeneration?: number | undefined;
	readonly fontScale?: number | undefined;
	readonly overscan?: number | undefined;
	readonly initialAnchorMode?: ScrollAnchorMode | undefined;
	readonly onWriteScrollTop?: ((scrollTop: number) => void) | undefined;
}) {
	const defaultItemHeightPx = options.defaultItemHeightPx ?? 48;
	const overscan = options.overscan ?? MESSAGE_SCROLLER_OVERSCAN;
	const heightCache = createRowHeightCache(MESSAGE_SCROLLER_HEIGHT_CACHE_MAX);

	let rows: ScrollerRowDescriptor[] = [...options.rows];
	let datasetGeneration = options.datasetGeneration ?? 1;
	let viewportHeightPx = options.viewportHeightPx;
	let containerWidthPx = options.containerWidthPx;
	let fontScale = options.fontScale ?? 1;
	let anchorMode: ScrollAnchorMode = options.initialAnchorMode ?? "following-bottom";
	let scrollTop = 0;
	let automatedWritesHalted = false;
	let automatedWriteCount = 0;
	let pendingRevealRowKey: string | null = null;
	let temporaryRevealCenterIndex: number | null = null;
	let pinnedKeys = new Set<string>(rows.filter((row) => row.pinned === true).map((row) => row.key));

	const keyOfRow = (row: ScrollerRowDescriptor): HeightCacheKey => ({
		datasetGeneration,
		rowKey: row.key,
		rowRevision: row.revision,
		containerWidthBucket: widthBucketFor(containerWidthPx),
		fontScale,
	});
	const heightOfRow = (row: ScrollerRowDescriptor) =>
		heightCache.get(keyOfRow(row)) ?? row.estimatedHeightPx ?? defaultItemHeightPx;
	const computeOffsets = () => {
		const offsets: number[] = new Array(rows.length + 1);
		let acc = 0;
		for (let i = 0; i < rows.length; i++) {
			offsets[i] = acc;
			const row = rows[i];
			acc += row !== undefined ? heightOfRow(row) : defaultItemHeightPx;
		}
		offsets[rows.length] = acc;
		return { offsets, total: acc };
	};
	const maxScrollTopFor = (total: number) => Math.max(0, total - viewportHeightPx);
	const computeAnchorAt = (currentScrollTop: number): ScrollAnchorPosition | null => {
		if (rows.length === 0) return null;
		const { offsets } = computeOffsets();
		let low = 0;
		let high = rows.length - 1;
		while (low < high) {
			const mid = Math.floor((low + high + 1) / 2);
			if ((offsets[mid] ?? 0) <= currentScrollTop) low = mid;
			else high = mid - 1;
		}
		const row = rows[low];
		return row === undefined
			? null
			: {
					rowKey: row.key,
					rowIndex: low,
					offsetWithinRowPx: Math.max(0, currentScrollTop - (offsets[low] ?? 0)),
				};
	};
	const buildVirtualizerProps = (): Virtualizer.Props => ({
		keys: rows.map((row) => row.key),
		itemSize: defaultItemHeightPx,
		sizes: rows.map(heightOfRow),
		measure: false,
		overscan,
		dataset: String(datasetGeneration),
		followEnd: { threshold: MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX, behavior: "instant" },
	});
	let virtualizerModel: Virtualizer.Model = Virtualizer.init(buildVirtualizerProps());
	const writeScrollTop = (next: number, isAutomated: boolean): void => {
		if (isAutomated && automatedWritesHalted) return;
		const clamped = Math.max(0, Math.min(maxScrollTopFor(computeOffsets().total), next));
		scrollTop = clamped;
		if (isAutomated) {
			automatedWriteCount += 1;
			options.onWriteScrollTop?.(clamped);
		}
		syncVirtualizerViewport();
	};
	const syncVirtualizerViewport = () => {
		const { total } = computeOffsets();
		const maxScroll = maxScrollTopFor(total);
		const a = computeAnchorAt(scrollTop);
		const anchor =
			a === null ? null : { index: a.rowIndex, key: a.rowKey, offset: a.offsetWithinRowPx };
		const msg = Virtualizer.Message.MovedViewport({
			start: scrollTop,
			height: viewportHeightPx,
			anchor,
			atStart: scrollTop <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX,
			atEnd: maxScroll - scrollTop <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX,
			overflowing: total > viewportHeightPx,
			length: total,
			scrolled: null,
		});
		virtualizerModel = Virtualizer.update(virtualizerModel, buildVirtualizerProps(), msg).model;
	};
	const restoreAnchor = (previousAnchor: ScrollAnchorPosition | null) => {
		if (automatedWritesHalted) return;
		const { offsets, total } = computeOffsets();
		if (anchorMode === "following-bottom") return writeScrollTop(maxScrollTopFor(total), true);
		if (previousAnchor === null) return;
		const nextIndex = rows.findIndex((row) => row.key === previousAnchor.rowKey);
		if (nextIndex !== -1)
			writeScrollTop((offsets[nextIndex] ?? 0) + previousAnchor.offsetWithinRowPx, true);
	};
	const buildSnapshot = (): MessageScrollerSnapshot => {
		const { offsets, total } = computeOffsets();
		const base = {
			anchorMode,
			scrollTop,
			viewportHeightPx,
			totalHeightPx: total,
			anchor: computeAnchorAt(scrollTop),
			automatedWritesHalted,
			automatedWriteCount,
			pendingRevealRowKey,
		};
		if (options.mode === "standard")
			return {
				...base,
				mode: "standard",
				renderedIndices: rows.map((_, i) => i),
				beforeSpacerPx: 0,
				gapSpacers: [],
				afterSpacerPx: 0,
				temporaryRevealRange: null,
			};
		const indexSet = new Set(Virtualizer.plan(virtualizerModel, buildVirtualizerProps()).items);
		for (let i = 0; i < rows.length; i++) {
			const r = rows[i];
			if (r && (r.pinned === true || pinnedKeys.has(r.key))) indexSet.add(i);
		}
		let temporaryRevealRange: { readonly start: number; readonly end: number } | null = null;
		if (temporaryRevealCenterIndex !== null && rows.length > 0) {
			const half = Math.floor((MESSAGE_SCROLLER_RESTORE_NEIGHBORS - 1) / 2);
			const hi = Math.min(
				rows.length - 1,
				Math.max(0, temporaryRevealCenterIndex - half) + MESSAGE_SCROLLER_RESTORE_NEIGHBORS - 1,
			);
			const lo = Math.max(0, hi - MESSAGE_SCROLLER_RESTORE_NEIGHBORS + 1);
			temporaryRevealRange = { start: lo, end: hi };
			for (let i = lo; i <= hi; i++) indexSet.add(i);
		}
		const renderedIndices = Array.from(indexSet).sort((a, b) => a - b);
		const first = renderedIndices[0] ?? 0;
		const last = renderedIndices[renderedIndices.length - 1] ?? -1;
		const beforeSpacerPx = renderedIndices.length === 0 ? total : (offsets[first] ?? 0);
		const gapSpacers: ScrollerGapSpacer[] = [];
		for (let i = 0; i < renderedIndices.length - 1; i++) {
			const prevIdx = renderedIndices[i];
			const nextIdx = renderedIndices[i + 1];
			if (prevIdx !== undefined && nextIdx !== undefined && nextIdx > prevIdx + 1) {
				const hPx = Math.max(0, (offsets[nextIdx] ?? 0) - (offsets[prevIdx + 1] ?? 0));
				if (hPx > 0)
					gapSpacers.push({ afterRowIndex: prevIdx, beforeRowIndex: nextIdx, heightPx: hPx });
			}
		}
		const afterSpacerPx = last < 0 ? 0 : Math.max(0, total - (offsets[last + 1] ?? total));
		return {
			...base,
			mode: "virtual",
			renderedIndices,
			beforeSpacerPx,
			gapSpacers,
			afterSpacerPx,
			temporaryRevealRange,
		};
	};

	if (anchorMode === "following-bottom") scrollTop = maxScrollTopFor(computeOffsets().total);
	syncVirtualizerViewport();

	const clearReveal = () => {
		temporaryRevealCenterIndex = null;
		pendingRevealRowKey = null;
	};
	const withAnchor = (fn: () => void): MessageScrollerSnapshot => {
		const prev = computeAnchorAt(scrollTop);
		fn();
		restoreAnchor(prev);
		return buildSnapshot();
	};
	return {
		heightCache,
		snapshot: buildSnapshot,
		setRows: (
			nextRows: readonly ScrollerRowDescriptor[],
			opts?: { readonly datasetGeneration?: number; readonly preserveAnchor?: boolean },
		) => {
			const prevAnchor = computeAnchorAt(scrollTop);
			if (opts?.datasetGeneration !== undefined) datasetGeneration = opts.datasetGeneration;
			rows = [...nextRows];
			if (opts?.preserveAnchor !== false) restoreAnchor(prevAnchor);
			else syncVirtualizerViewport();
			return buildSnapshot();
		},
		prependRows: (prepended: readonly ScrollerRowDescriptor[]) =>
			prepended.length === 0
				? buildSnapshot()
				: withAnchor(() => {
						rows = [...prepended, ...rows];
						if (temporaryRevealCenterIndex !== null) temporaryRevealCenterIndex += prepended.length;
					}),
		appendRows: (appended: readonly ScrollerRowDescriptor[]) =>
			appended.length === 0
				? buildSnapshot()
				: withAnchor(() => {
						rows = [...rows, ...appended];
					}),
		measureRow: (rowKey: string, heightPx: number) =>
			withAnchor(() => {
				const row = rows.find((item) => item.key === rowKey);
				if (row) heightCache.set(keyOfRow(row), heightPx);
			}),
		resizeViewport: (vh: number, cw: number, fs?: number) =>
			withAnchor(() => {
				viewportHeightPx = vh;
				containerWidthPx = cw;
				if (fs !== undefined) fontScale = fs;
			}),
		scrollToRow: (rowKey: string, peekPx = MESSAGE_SCROLLER_PEEK_PX) => {
			const idx = rows.findIndex((item) => item.key === rowKey);
			if (idx === -1) return buildSnapshot();
			automatedWritesHalted = false;
			anchorMode = "settling-jump";
			pendingRevealRowKey = rowKey;
			temporaryRevealCenterIndex = idx;
			writeScrollTop(Math.max(0, (computeOffsets().offsets[idx] ?? 0) - peekPx), true);
			anchorMode = "anchored-to-message";
			return buildSnapshot();
		},
		onUserScroll: (nextScrollTop: number) => {
			const maxScroll = maxScrollTopFor(computeOffsets().total);
			scrollTop = Math.max(0, Math.min(maxScroll, nextScrollTop));
			clearReveal();
			const atBottom = maxScroll - scrollTop <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX;
			anchorMode = atBottom ? "following-bottom" : "free-scrolling";
			if (atBottom) automatedWritesHalted = false;
			syncVirtualizerViewport();
			return buildSnapshot();
		},
		interruptByUserInput: (kind: UserScrollInterruptKind, key?: string) => {
			// invariant(04-hudson-ui): halt all automated scroll writes immediately on user scroll input
			if (kind === "keydown" && (!key || !MESSAGE_SCROLLER_SCROLL_KEYS.has(key))) return false;
			if (maxScrollTopFor(computeOffsets().total) <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX)
				return false;
			automatedWritesHalted = true;
			clearReveal();
			if (anchorMode === "settling-jump" || anchorMode === "following-bottom")
				anchorMode = "free-scrolling";
			const msg = Virtualizer.Message.ScrolledByUser();
			virtualizerModel = Virtualizer.update(virtualizerModel, buildVirtualizerProps(), msg).model;
			return true;
		},
		resumeBottomFollow: () => {
			automatedWritesHalted = false;
			anchorMode = "following-bottom";
			clearReveal();
			writeScrollTop(maxScrollTopFor(computeOffsets().total), true);
			return buildSnapshot();
		},
		setPinnedRows: (keys: readonly string[]) => {
			pinnedKeys = new Set(keys);
			return buildSnapshot();
		},
	};
}

type MessageScrollerMountEvent =
	| {
			readonly _tag: "UserInterrupt";
			readonly kind: UserScrollInterruptKind;
			readonly key?: string | undefined;
	  }
	| { readonly _tag: "UserScroll"; readonly scrollTop: number };

export const MessageScrollerMount = Mount.makeStream(
	"HudsonMessageScroller",
	{
		args: {
			scrollTop: Schema.Number,
			automatedWritesHalted: Schema.Boolean,
			automatedWriteCount: Schema.Number,
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<MessageScrollerMountEvent>((queue) =>
			Effect.gen(function* () {
				let halted = args.automatedWritesHalted;
				let lastWriteCount = args.automatedWriteCount;
				let expectedTop: number | null = null;
				const applyTop = (nextTop: number) => {
					if (halted) return;
					expectedTop = nextTop;
					node.scrollTop = nextTop;
					if (Math.abs(node.scrollTop - nextTop) > 1) expectedTop = node.scrollTop;
				};
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						applyTop(args.scrollTop);
						const abort = new AbortController();
						const sig = { signal: abort.signal };
						const pSig = { passive: true, signal: abort.signal };
						const halt = (kind: UserScrollInterruptKind, key?: string) => {
							halted = true;
							expectedTop = null;
							Queue.offerUnsafe(queue, { _tag: "UserInterrupt", kind, key });
						};
						for (const k of ["wheel", "touchstart"] as const)
							node.addEventListener(k, () => halt(k), pSig);
						node.addEventListener("pointerdown", () => halt("pointerdown"), sig);
						node.addEventListener(
							"keydown",
							(e) => {
								if (MESSAGE_SCROLLER_SCROLL_KEYS.has(e.key)) halt("keydown", e.key);
							},
							sig,
						);
						node.addEventListener(
							"scroll",
							() => {
								// external(Chromium async scroll event): native scroll fires asynchronously after programmatic scrollTop assignment
								if (expectedTop !== null && Math.abs(node.scrollTop - expectedTop) <= 1) {
									expectedTop = null;
									return;
								}
								expectedTop = null;
								Queue.offerUnsafe(queue, { _tag: "UserScroll", scrollTop: node.scrollTop });
							},
							pSig,
						);
						return () => abort.abort();
					}),
					(cleanup) => Effect.sync(cleanup),
				);
				yield* trackChanges(changes, (next) => {
					if (next.automatedWritesHalted) halted = true;
					else if (next.automatedWriteCount > lastWriteCount) {
						halted = false;
						lastWriteCount = next.automatedWriteCount;
						applyTop(next.scrollTop);
					} else if (!halted && node.scrollTop !== next.scrollTop) applyTop(next.scrollTop);
				});
			}),
		),
);

export function MessageScroller<Msg, R = never>(
	h: Html.H<Msg>,
	props: {
		readonly snapshot: MessageScrollerSnapshot;
		readonly rows: readonly ScrollerRowDescriptor[];
		readonly renderRow: (row: ScrollerRowDescriptor, index: number) => View.Content<Msg, R>;
		readonly className?: string | undefined;
		readonly onJumpToBottom?: Msg | undefined;
		readonly onUserInterrupt?: ((kind: UserScrollInterruptKind, key?: string) => Msg) | undefined;
		readonly onUserScroll?: ((scrollTop: number) => Msg) | undefined;
	},
) {
	const snap = props.snapshot;
	const { onUserInterrupt, onUserScroll } = props;
	const gaps = new Map(snap.gapSpacers.map((g) => [g.beforeRowIndex, g]));
	const spacer = (slot: string, hPx: number, extra?: Record<string, string>) =>
		h.div
			.attrs({ "data-slot": slot, "aria-hidden": "true", ...extra })
			.style({ height: `${hPx}px` });
	const items = snap.renderedIndices.flatMap((idx) => {
		const row = props.rows[idx];
		if (row === undefined) return [];
		const g = gaps.get(idx);
		const gapEl =
			g && g.heightPx > 0
				? [
						spacer("message-scroller-spacer-gap", g.heightPx, {
							"data-after-index": String(g.afterRowIndex),
							"data-before-index": String(g.beforeRowIndex),
						}),
					]
				: [];
		const rowEl = h.div
			.attrs({
				"data-slot": "message-scroller-item",
				"data-row-key": row.key,
				"data-row-index": String(idx),
			})
			.children(props.renderRow(row, idx));
		return [...gapEl, rowEl];
	});
	const mountArgs = {
		scrollTop: snap.scrollTop,
		automatedWritesHalted: snap.automatedWritesHalted,
		automatedWriteCount: snap.automatedWriteCount,
	};
	const vpStyle = {
		overflowY: "auto",
		...(snap.viewportHeightPx > 0
			? { height: `${snap.viewportHeightPx}px`, maxHeight: "100%" }
			: {}),
	};
	const showJump =
		snap.anchorMode !== "following-bottom" &&
		snap.totalHeightPx - snap.viewportHeightPx - snap.scrollTop >
			MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX &&
		props.onJumpToBottom !== undefined;
	return h.div
		.class("hudson-message-scroller", props.className)
		.attrs({
			"data-slot": "message-scroller",
			"data-mode": snap.mode,
			"data-anchor-mode": snap.anchorMode,
		})
		.children(
			h.div
				.attrs({
					"data-slot": "message-scroller-viewport",
					role: "log",
					"aria-live": "polite",
					tabindex: "0",
				})
				.style(vpStyle)
				.onMount(
					MessageScrollerMount(mountArgs).pipe(
						Mount.map((ev) =>
							ev._tag === "UserInterrupt"
								? (onUserInterrupt?.(ev.kind, ev.key) ?? Component.noop)
								: (onUserScroll?.(ev.scrollTop) ?? Component.noop),
						),
					),
				)
				.children(
					snap.beforeSpacerPx > 0
						? spacer("message-scroller-spacer-before", snap.beforeSpacerPx)
						: null,
					items,
					snap.afterSpacerPx > 0
						? spacer("message-scroller-spacer-after", snap.afterSpacerPx)
						: null,
				),
			showJump
				? Button(h, {
						variant: "outline",
						size: "icon",
						icon: "arrow-down",
						ariaLabel: "Jump to latest",
						onPress: props.onJumpToBottom,
					}).attrs({ "data-slot": "jump-to-latest", title: "Jump to latest" })
				: null,
		);
}

export type ViewerPlacement = "dock" | "sheet" | "maximised" | "parked";
export interface ViewerBounds {
	readonly top: number;
	readonly left: number;
	readonly width: number;
	readonly height: number;
}
type ViewerKind = "iframe" | "terminal" | "diff" | "pdf" | "custom";
interface ConnectedViewerEntry {
	readonly id: string;
	readonly kind: ViewerKind;
	readonly element: HTMLElement;
	readonly placement: ViewerPlacement;
	readonly bounds?: ViewerBounds | undefined;
	readonly onDispose: () => void;
}
export interface ConnectedViewerState {
	readonly id: string;
	readonly kind: ViewerKind;
	readonly placement: ViewerPlacement;
	readonly element: HTMLElement;
	readonly slotElement: HTMLElement;
	readonly bounds: ViewerBounds;
	readonly parkedOrder: number | null;
}
export interface ConnectedViewerHostController {
	readonly hostId: string;
	readonly hostElement: HTMLElement;
	readonly mount: (entry: ConnectedViewerEntry) => ConnectedViewerState;
	readonly setPlacement: (
		id: string,
		placement: ViewerPlacement,
		bounds?: ViewerBounds,
	) => ConnectedViewerState | null;
	readonly close: (id: string) => boolean;
	readonly disposeAll: () => void;
	readonly get: (id: string) => ConnectedViewerState | undefined;
	readonly list: () => readonly ConnectedViewerState[];
	readonly parkedCount: () => number;
}
type InternalViewerRecord = ConnectedViewerEntry & {
	readonly slotElement: HTMLElement;
	bounds: ViewerBounds;
	placement: ViewerPlacement;
	parkedOrder: number | null;
	savedFocus: HTMLElement | null;
	disposed: boolean;
};

const DEFAULT_VIEWER_BOUNDS: ViewerBounds = { top: 0, left: 0, width: 640, height: 480 };
const connectedViewerHostRegistry = new Map<string, ConnectedViewerHostController>();
let nextConnectedViewerHostId = 0;
const fixedBoundsStyle = (b: ViewerBounds) => ({
	position: "fixed",
	top: `${b.top}px`,
	left: `${b.left}px`,
	width: `${b.width}px`,
	height: `${b.height}px`,
});

export function createConnectedViewerHost(options: {
	readonly shellRoot?: HTMLElement | undefined;
	readonly rootDocument?: Document | undefined;
	readonly hostId?: string | undefined;
	readonly maxParked?: number | undefined;
}): ConnectedViewerHostController {
	const doc = options.shellRoot?.ownerDocument ?? options.rootDocument ?? document;
	const hostId = options.hostId ?? `hudson-viewer-host-${++nextConnectedViewerHostId}`;
	const maxParked = Math.max(0, options.maxParked ?? 4);
	const hostElement = doc.createElement("div");
	hostElement.setAttribute("data-slot", "connected-viewer-host");
	hostElement.setAttribute("data-host-id", hostId);
	options.shellRoot?.appendChild(hostElement);

	const viewers = new Map<string, InternalViewerRecord>();
	let parkedCounter = 0;

	const applyPlacementStyles = (r: InternalViewerRecord) => {
		const slot = r.slotElement;
		slot.setAttribute("data-placement", r.placement);
		Object.assign(slot.style, fixedBoundsStyle(r.bounds), {
			visibility: r.placement === "parked" ? "hidden" : "visible",
			pointerEvents: r.placement === "parked" ? "none" : "auto",
		});
		if (r.placement === "parked") {
			slot.setAttribute("inert", "");
			slot.setAttribute("aria-hidden", "true");
		} else {
			slot.removeAttribute("inert");
			slot.removeAttribute("aria-hidden");
		}
	};

	const toPublic = ({
		id,
		kind,
		placement,
		element,
		slotElement,
		bounds,
		parkedOrder,
	}: InternalViewerRecord): ConnectedViewerState => ({
		id,
		kind,
		placement,
		element,
		slotElement,
		bounds,
		parkedOrder,
	});

	const disposeRecord = (r: InternalViewerRecord): boolean => {
		if (r.disposed) return false;
		r.disposed = true;
		viewers.delete(r.id);
		if (r.slotElement.parentElement === hostElement) hostElement.removeChild(r.slotElement);
		r.onDispose();
		return true;
	};

	const enforceParkedCap = () => {
		const parked = Array.from(viewers.values())
			.filter((r) => r.placement === "parked")
			.sort((a, b) => (a.parkedOrder ?? 0) - (b.parkedOrder ?? 0));
		while (parked.length > maxParked) {
			const victim = parked.shift();
			if (victim !== undefined) disposeRecord(victim);
		}
	};

	const transitionPlacement = (
		r: InternalViewerRecord,
		placement: ViewerPlacement,
		bounds?: ViewerBounds,
	): ConnectedViewerState => {
		const prev = r.placement;
		if (prev !== "parked" && placement === "parked") {
			const active = doc.activeElement;
			r.savedFocus =
				active instanceof HTMLElement && r.slotElement.contains(active) ? active : null;
		}
		r.placement = placement;
		if (bounds !== undefined) r.bounds = bounds;
		r.parkedOrder =
			placement === "parked"
				? prev !== "parked" || r.parkedOrder === null
					? ++parkedCounter
					: r.parkedOrder
				: null;
		applyPlacementStyles(r);
		if (placement === "parked") enforceParkedCap();
		else if (prev === "parked" && r.savedFocus?.isConnected) r.savedFocus.focus();
		return toPublic(r);
	};

	const withRec = <T>(id: string, fn: (r: InternalViewerRecord) => T): T | null => {
		const r = viewers.get(id);
		return r ? fn(r) : null;
	};

	const controller: ConnectedViewerHostController = {
		hostId,
		hostElement,
		mount: (entry) => {
			const existing = viewers.get(entry.id);
			if (existing !== undefined)
				return transitionPlacement(existing, entry.placement, entry.bounds);
			// invariant(04-hudson-ui): mount live viewer DOM nodes once inside stable connected slots and never reparent via appendChild
			const slotElement = doc.createElement("div");
			slotElement.setAttribute("data-slot", "connected-viewer-slot");
			slotElement.setAttribute("data-viewer-id", entry.id);
			slotElement.setAttribute("data-viewer-kind", entry.kind);
			slotElement.appendChild(entry.element);
			hostElement.appendChild(slotElement);
			const record: InternalViewerRecord = {
				id: entry.id,
				kind: entry.kind,
				element: entry.element,
				slotElement,
				onDispose: entry.onDispose,
				placement: entry.placement,
				bounds: entry.bounds ?? DEFAULT_VIEWER_BOUNDS,
				parkedOrder: entry.placement === "parked" ? ++parkedCounter : null,
				savedFocus: null,
				disposed: false,
			};
			viewers.set(entry.id, record);
			applyPlacementStyles(record);
			if (entry.placement === "parked") enforceParkedCap();
			return toPublic(record);
		},
		setPlacement: (id, placement, bounds) =>
			withRec(id, (r) => transitionPlacement(r, placement, bounds)),
		close: (id) => withRec(id, disposeRecord) === true,
		disposeAll: () => {
			for (const r of Array.from(viewers.values())) disposeRecord(r);
			connectedViewerHostRegistry.delete(hostId);
		},
		get: (id) => withRec(id, toPublic) ?? undefined,
		list: () => Array.from(viewers.values()).map(toPublic),
		parkedCount: () => Array.from(viewers.values()).filter((r) => r.placement === "parked").length,
	};

	connectedViewerHostRegistry.set(hostId, controller);
	return controller;
}

const ConnectedViewerHostMount = Mount.make(
	"HudsonConnectedViewerHost",
	{
		args: {
			hostId: Schema.optional(Schema.String),
			viewers: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					placement: Schema.Literals(["dock", "sheet", "maximised", "parked"]),
					bounds: Schema.optional(
						Schema.Struct({
							top: Schema.Number,
							left: Schema.Number,
							width: Schema.Number,
							height: Schema.Number,
						}),
					),
				}),
			),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			let attached = false;
			const sync = (next: typeof args) => {
				if (next.hostId === undefined) return;
				const c = connectedViewerHostRegistry.get(next.hostId);
				if (!c) return;
				// invariant(04-hudson-ui): never reparent an already-connected viewer host container, which would reload live iframes
				if (!c.hostElement.isConnected) {
					node.appendChild(c.hostElement);
					attached = true;
				}
				for (const v of next.viewers) c.setPlacement(v.id, v.placement, v.bounds);
			};
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					sync(args);
					return () => {
						if (!attached || args.hostId === undefined) return;
						const c = connectedViewerHostRegistry.get(args.hostId);
						if (c && c.hostElement.parentElement === node) node.removeChild(c.hostElement);
						attached = false;
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			);
			yield* Stream.runForEach(changes, (next) => Effect.sync(() => sync(next)));
			return Component.noop;
		}),
);

export function ConnectedViewerHost<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly controller?: ConnectedViewerHostController | undefined;
		readonly hostId?: string | undefined;
		readonly viewers: readonly {
			readonly id: string;
			readonly kind: ConnectedViewerEntry["kind"];
			readonly placement: ViewerPlacement;
			readonly title: string;
			readonly bounds?: ViewerBounds | undefined;
		}[];
		readonly className?: string | undefined;
	},
) {
	const hostId = props.controller?.hostId ?? props.hostId;
	return h.div
		.class("hudson-connected-viewer-host", props.className)
		.attrs({
			"data-slot": "connected-viewer-host-root",
			...(hostId !== undefined ? { "data-host-id": hostId } : {}),
		})
		.onMount(
			ConnectedViewerHostMount({
				hostId,
				viewers: props.viewers.map(({ id, placement, bounds }) => ({ id, placement, bounds })),
			}),
		)
		.children(
			hostId !== undefined
				? null
				: props.viewers.map((v) =>
						h.div
							.attrs({
								"data-slot": "connected-viewer-slot",
								"data-viewer-id": v.id,
								"data-viewer-kind": v.kind,
								"data-placement": v.placement,
								...(v.placement === "parked"
									? { inert: "" as const, "aria-hidden": "true" as const }
									: {}),
							})
							.style(v.bounds ? fixedBoundsStyle(v.bounds) : {})
							.children(
								h.div
									.attr("data-slot", "viewer-chrome-label")
									.children(
										renderIcon(h, v.kind === "terminal" ? "terminal" : "panel-right", { size: 14 }),
										v.title,
									),
							),
					),
		);
}

export interface SplitThreadPaneSlot {
	readonly threadId: string;
	readonly side: "left" | "right";
	readonly gridColumn: 1 | 3;
	readonly focused: boolean;
}

const splitCols = (r: number) => `minmax(240px,${r}fr) 1px minmax(240px,${1 - r}fr)`;

const SplitThreadDividerMount = Mount.makeStream(
	"HudsonSplitThreadDivider",
	{ args: { ratio: Schema.Number } },
	(node: HTMLElement, args) =>
		Stream.callback<number>((queue) => {
			let last = args.ratio;
			const grid = node.closest<HTMLElement>('[data-slot="split-thread-panes"]');
			const apply = (r: number) => {
				if (!grid) return;
				last = Math.max(0.15, Math.min(0.85, r));
				grid.style.gridTemplateColumns = splitCols(last);
			};
			return mountPointerDrag(
				node,
				"col-resize",
				{
					onStart: () => Boolean(grid),
					onMove: (e) => {
						const r = grid?.getBoundingClientRect();
						if (!r || r.width <= 481) return;
						const m = 240 / r.width;
						apply(Math.max(m, Math.min(1 - m, (e.clientX - r.left) / r.width)));
					},
					onEnd: () => Queue.offerUnsafe(queue, last),
				},
				(signal) => {
					node.addEventListener(
						"dblclick",
						() => {
							apply(0.5);
							Queue.offerUnsafe(queue, 0.5);
						},
						{ signal },
					);
					return undefined;
				},
			);
		}),
);

export function SplitThreadPanes<Msg, Out extends View.Content<Msg, unknown>>(
	h: Html.H<Msg>,
	props: {
		readonly slots: readonly SplitThreadPaneSlot[];
		readonly ratio: number;
		readonly renderPane: (slot: SplitThreadPaneSlot) => Out;
		readonly onRatioCommit?: ((ratio: number) => Msg) | undefined;
		readonly onDividerKey?: ((key: string) => Msg) | undefined;
		readonly onFocusPane?: ((side: "left" | "right") => Msg) | undefined;
		readonly className?: string | undefined;
	},
): View.Content<Msg, View.Requirements<Out>> {
	// invariant(02-desktop-ui-§4.4): alphabetical threadId DOM order + gridColumn assignment prevents unmounting surviving pane across swaps
	const clamped = Math.max(0.15, Math.min(0.85, props.ratio));
	const divider = onNavKeys(
		h.div
			.key("split-thread-divider")
			.attrs(
				sepAttrs(
					"Resize split threads",
					"vertical",
					15,
					85,
					Math.round(clamped * 100),
					"split-divider",
				),
			)
			.style({ gridColumn: "2", gridRow: "1", cursor: "col-resize", width: "1px" })
			.onMount(
				SplitThreadDividerMount({ ratio: clamped }).pipe(
					Mount.map((r) => props.onRatioCommit?.(r) ?? Component.noop),
				),
			),
		[...H_KEYS, "Enter"],
		props.onDividerKey,
	);
	return h.div
		.class("hudson-split-thread-panes", props.className)
		.attr("data-slot", "split-thread-panes")
		.style({ display: "grid", height: "100%", gridTemplateColumns: splitCols(clamped) })
		.children(
			...[...props.slots]
				.sort((a, b) => a.threadId.localeCompare(b.threadId))
				.map((s) => {
					const pane = h.div
						.key(s.threadId)
						.attrs({
							"data-slot": "split-thread-pane",
							"data-thread-id": s.threadId,
							"data-side": s.side,
							"data-focused": String(s.focused),
						})
						.style({
							gridColumn: String(s.gridColumn),
							gridRow: "1",
							minWidth: "240px",
							overflow: "hidden",
						})
						.children(props.renderPane(s));
					return props.onFocusPane ? pane.on("focusin", () => props.onFocusPane?.(s.side)) : pane;
				}),
			divider,
		);
}

export function SplitSidebarPairRow<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly leftId: string;
		readonly rightId: string;
		readonly leftTitle: string;
		readonly rightTitle: string;
		readonly focus: "left" | "right";
		readonly onSelect: (threadId: string) => Msg;
		readonly onCloseSide: (side: "left" | "right") => Msg;
		readonly onUnsplit: Msg;
	},
) {
	return h.div.attrs({ "data-slot": "split-pair", class: "thread-row split-pair" }).children(
		...(
			[
				["left", props.leftId, props.leftTitle],
				["right", props.rightId, props.rightTitle],
			] as const
		).map(([side, id, title]) =>
			h.div
				.key(`${side}:${id}`)
				.attrs({
					"data-slot": "split-pill",
					"data-side": side,
					"data-focused": String(props.focus === side),
				})
				.children(
					h.button
						.attrs({ type: "button", "data-slot": "split-pill-select", title })
						.on("click", () => props.onSelect(id))
						.children(title),
					h.button
						.attrs({
							type: "button",
							"data-slot": "split-pill-close",
							"aria-label": `Close ${title} in split`,
						})
						.on("click", () => props.onCloseSide(side))
						.children("×"),
				),
		),
		Button(h, {
			variant: "ghost",
			size: "icon",
			icon: "close",
			ariaLabel: "Unsplit",
			onPress: props.onUnsplit,
		}),
	);
}
