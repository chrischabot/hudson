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

interface SplitPanelConfig {
	readonly axis: SplitAxis;
	readonly role: SplitRole;
	readonly minSecondaryPx: number;
	readonly minPrimaryPx: number;
	readonly maxSecondaryRatio: number;
	readonly handleSizePx: number;
	readonly keyboardStepPx: number;
}

export const SPLIT_PANEL_DEFAULTS: Readonly<Record<SplitRole, SplitPanelConfig>> = {
	inspector: {
		axis: "horizontal",
		role: "inspector",
		minSecondaryPx: 360,
		minPrimaryPx: 360,
		maxSecondaryRatio: 0.7,
		handleSizePx: LAYOUT_TOKENS.baizeBoundaryWidthPx,
		keyboardStepPx: 16,
	},
	bottom: {
		axis: "vertical",
		role: "bottom",
		minSecondaryPx: 120,
		minPrimaryPx: 240,
		maxSecondaryRatio: 0.7,
		handleSizePx: LAYOUT_TOKENS.baizeBoundaryWidthPx,
		keyboardStepPx: 16,
	},
} as const;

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

function computeSplitBounds(containerSizePx: number, config: SplitPanelConfig): SplitBounds {
	const availablePx = Math.max(0, containerSizePx - config.handleSizePx);
	const maxByRatio = Math.floor(availablePx * config.maxSecondaryRatio);
	const maxByPrimaryFloor = Math.max(0, availablePx - config.minPrimaryPx);
	const rawMaxPx = Math.max(0, Math.min(maxByRatio, maxByPrimaryFloor));
	const exceedsCapacity =
		availablePx < config.minPrimaryPx + config.minSecondaryPx || rawMaxPx < config.minSecondaryPx;
	return {
		availablePx,
		minPx: config.minSecondaryPx,
		maxPx: exceedsCapacity ? 0 : rawMaxPx,
		exceedsCapacity,
	};
}

function clampPx(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.round(value)));
}

export function createSplitPanelState(
	preferredSizePx: number,
	containerSizePx: number,
	config: SplitPanelConfig,
	collapsed = false,
): SplitPanelState {
	const bounds = computeSplitBounds(containerSizePx, config);
	const collapsedBySpace = bounds.exceedsCapacity;
	const renderedSizePx =
		collapsed || collapsedBySpace ? 0 : clampPx(preferredSizePx, bounds.minPx, bounds.maxPx);
	return {
		committedSizePx: preferredSizePx,
		renderedSizePx,
		collapsed,
		collapsedBySpace,
		bounds,
	};
}

export function reconcileSplitViewport(
	state: SplitPanelState,
	containerSizePx: number,
	config: SplitPanelConfig,
): SplitPanelState {
	// invariant(04-hudson-ui): transient viewport squeezes clamp renderedSizePx without overwriting committedSizePx
	const bounds = computeSplitBounds(containerSizePx, config);
	const collapsedBySpace = bounds.exceedsCapacity;
	const renderedSizePx =
		state.collapsed || collapsedBySpace
			? 0
			: clampPx(state.committedSizePx, bounds.minPx, bounds.maxPx);
	return {
		committedSizePx: state.committedSizePx,
		renderedSizePx,
		collapsed: state.collapsed,
		collapsedBySpace,
		bounds,
	};
}

export function commitSplitUserResize(
	state: SplitPanelState,
	requestedSizePx: number,
	containerSizePx: number,
	config: SplitPanelConfig,
): SplitPanelState {
	const bounds = computeSplitBounds(containerSizePx, config);
	if (bounds.exceedsCapacity) {
		return {
			...state,
			renderedSizePx: 0,
			collapsedBySpace: true,
			bounds,
		};
	}
	const clamped = clampPx(requestedSizePx, bounds.minPx, bounds.maxPx);
	return {
		...state,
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
	if (bounds.exceedsCapacity) {
		return {
			handled: false,
			state: {
				...state,
				renderedSizePx: 0,
				collapsedBySpace: true,
				bounds,
			},
		};
	}
	if (key === "Enter") {
		const nextCollapsed = !state.collapsed;
		return {
			handled: true,
			state: {
				committedSizePx: state.committedSizePx,
				renderedSizePx: nextCollapsed
					? 0
					: clampPx(state.committedSizePx, bounds.minPx, bounds.maxPx),
				collapsed: nextCollapsed,
				collapsedBySpace: false,
				bounds,
			},
		};
	}
	if (key === "Home") {
		return {
			handled: true,
			state: commitSplitUserResize(state, bounds.minPx, containerSizePx, config),
		};
	}
	if (key === "End") {
		return {
			handled: true,
			state: commitSplitUserResize(state, bounds.maxPx, containerSizePx, config),
		};
	}
	const step = config.keyboardStepPx;
	const base = state.collapsed ? bounds.minPx : state.renderedSizePx;
	if (config.axis === "horizontal") {
		if (key === "ArrowLeft") {
			const delta = direction === "rtl" ? -step : step;
			return {
				handled: true,
				state: commitSplitUserResize(state, base + delta, containerSizePx, config),
			};
		}
		if (key === "ArrowRight") {
			const delta = direction === "rtl" ? step : -step;
			return {
				handled: true,
				state: commitSplitUserResize(state, base + delta, containerSizePx, config),
			};
		}
	} else {
		if (key === "ArrowUp") {
			return {
				handled: true,
				state: commitSplitUserResize(state, base + step, containerSizePx, config),
			};
		}
		if (key === "ArrowDown") {
			return {
				handled: true,
				state: commitSplitUserResize(state, base - step, containerSizePx, config),
			};
		}
	}
	return { handled: false, state };
}

type SplitPanelMountEvent =
	| { readonly kind: "drag"; readonly requestedSizePx: number; readonly containerSizePx: number }
	| { readonly kind: "container-resize"; readonly containerSizePx: number };

const SplitPanelResizeMount = Mount.makeStream(
	"HudsonSplitPanelResize",
	{
		args: {
			axis: Schema.Literals(["horizontal", "vertical"]),
			direction: Schema.Literals(["ltr", "rtl"]),
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<SplitPanelMountEvent>((queue) =>
			Effect.gen(function* () {
				let axis: SplitAxis = args.axis;
				let direction: LayoutDirection = args.direction;
				let activePointerId: number | null = null;
				let startPosition = 0;
				let startSize = 0;
				let lastObservedSize = -1;
				const container =
					node.closest<HTMLElement>('[data-slot="split-panel"]') ?? node.parentElement;

				const measureContainer = (): number => {
					if (container === null) return 0;
					const rect = container.getBoundingClientRect();
					const raw =
						axis === "horizontal"
							? rect.width || container.clientWidth
							: rect.height || container.clientHeight;
					return Math.round(raw);
				};

				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const abort = new AbortController();
						const onPointerDown = (event: PointerEvent) => {
							if (event.button !== 0 || event.isPrimary === false || activePointerId !== null)
								return;
							activePointerId = event.pointerId;
							startPosition = axis === "horizontal" ? event.clientX : event.clientY;
							startSize =
								node.dataset.collapsed === "true" ? 0 : Number(node.getAttribute("aria-valuenow"));
							node.setAttribute("data-dragging", "true");
							try {
								node.setPointerCapture(event.pointerId);
							} catch {}
						};
						const onPointerMove = (event: PointerEvent) => {
							if (activePointerId === null || event.pointerId !== activePointerId) return;
							if (container === null) return;
							const containerSizePx = measureContainer();
							const travel =
								(axis === "horizontal" ? event.clientX : event.clientY) - startPosition;
							const requestedSizePx = Math.round(
								startSize + (axis === "horizontal" && direction === "rtl" ? travel : -travel),
							);
							Queue.offerUnsafe(queue, {
								kind: "drag",
								requestedSizePx,
								containerSizePx,
							});
						};
						const endDrag = (event: PointerEvent) => {
							if (activePointerId === null || event.pointerId !== activePointerId) return;
							activePointerId = null;
							node.removeAttribute("data-dragging");
							try {
								if (typeof node.releasePointerCapture === "function") {
									node.releasePointerCapture(event.pointerId);
								}
							} catch {}
						};
						node.addEventListener("pointerdown", onPointerDown, { signal: abort.signal });
						node.addEventListener("pointermove", onPointerMove, { signal: abort.signal });
						node.addEventListener("pointerup", endDrag, { signal: abort.signal });
						node.addEventListener("pointercancel", endDrag, { signal: abort.signal });
						node.addEventListener("lostpointercapture", endDrag, { signal: abort.signal });

						let observer: ResizeObserver | null = null;
						const win = node.ownerDocument.defaultView;
						const ResizeObserverCtor =
							win !== null && typeof win.ResizeObserver === "function"
								? win.ResizeObserver
								: typeof globalThis.ResizeObserver === "function"
									? globalThis.ResizeObserver
									: null;
						if (ResizeObserverCtor !== null && container !== null) {
							observer = new ResizeObserverCtor((entries) => {
								const entry = entries[0];
								const nextSize =
									entry !== undefined
										? Math.round(
												axis === "horizontal"
													? entry.contentRect.width || measureContainer()
													: entry.contentRect.height || measureContainer(),
											)
										: measureContainer();
								if (nextSize > 0 && nextSize !== lastObservedSize) {
									lastObservedSize = nextSize;
									Queue.offerUnsafe(queue, {
										kind: "container-resize",
										containerSizePx: nextSize,
									});
								}
							});
							observer.observe(container);
						}

						return () => {
							abort.abort();
							observer?.disconnect();
						};
					}),
					(cleanup) => Effect.sync(cleanup),
				);

				yield* Stream.runForEach(changes, (next) =>
					Effect.sync(() => {
						axis = next.axis;
						direction = next.direction;
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

interface ResizableSplitPanelProps<Msg, R = never> {
	readonly role: SplitRole;
	readonly state: SplitPanelState;
	readonly config?: SplitPanelConfig | undefined;
	readonly direction?: LayoutDirection | undefined;
	readonly handleLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly primary: View.Content<Msg, R>;
	readonly secondary: View.Content<Msg, R>;
	readonly onKeyResize?: ((key: string) => Msg) | undefined;
	readonly onPointerResize?:
		| ((requestedSizePx: number, containerSizePx: number) => Msg)
		| undefined;
	readonly onContainerResize?: ((containerSizePx: number) => Msg) | undefined;
}

export function ResizableSplitPanel<Msg, R = never>(
	h: Html.H<Msg>,
	props: ResizableSplitPanelProps<Msg, R>,
) {
	const config = props.config ?? SPLIT_PANEL_DEFAULTS[props.role];
	const onKeyResize = props.onKeyResize;
	const onPointerResize = props.onPointerResize;
	const onContainerResize = props.onContainerResize;
	const effectiveCollapsed = props.state.collapsed || props.state.collapsedBySpace;
	const separatorOrientation = config.axis === "horizontal" ? "vertical" : "horizontal";
	const secondaryTrack = effectiveCollapsed ? "0px" : `${props.state.renderedSizePx}px`;
	const handleTrack = `${config.handleSizePx}px`;
	const gridStyle =
		config.axis === "horizontal"
			? {
					display: "grid",
					"grid-template-columns": `minmax(0, 1fr) ${handleTrack} ${secondaryTrack}`,
				}
			: {
					display: "grid",
					"grid-template-rows": `minmax(0, 1fr) ${handleTrack} ${secondaryTrack}`,
				};

	let handle = h.div
		.attrs({
			role: "separator",
			tabindex: config.handleSizePx === 0 ? "-1" : "0",
			...(config.handleSizePx === 0 ? { "data-inactive": "" } : {}),
			"aria-orientation": separatorOrientation,
			"aria-label": props.handleLabel ?? `Resize ${props.role} panel`,
			"aria-valuemin": String(props.state.bounds.minPx),
			"aria-valuemax": String(props.state.bounds.maxPx),
			"aria-valuenow": String(props.state.renderedSizePx),
			"data-slot": "split-handle",
			"data-baize-door": "",
			"data-collapsed": effectiveCollapsed ? "true" : "false",
			"data-space-collapsed": props.state.collapsedBySpace ? "true" : "false",
		})
		.onMount(
			SplitPanelResizeMount({
				axis: config.axis,
				direction: props.direction ?? "ltr",
			}).pipe(
				Mount.map((ev) => {
					if (ev.kind === "drag") {
						return onPointerResize !== undefined
							? onPointerResize(ev.requestedSizePx, ev.containerSizePx)
							: Component.noop;
					}
					return onContainerResize !== undefined
						? onContainerResize(ev.containerSizePx)
						: Component.noop;
				}),
			),
		);
	if (onKeyResize !== undefined) {
		handle = handle.on(
			"keydown",
			({ key }) =>
				key === "ArrowLeft" ||
				key === "ArrowRight" ||
				key === "ArrowUp" ||
				key === "ArrowDown" ||
				key === "Home" ||
				key === "End" ||
				key === "Enter"
					? onKeyResize(key)
					: undefined,
			{ preventDefault: true },
		);
	}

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
				.attrs({
					"data-slot": "split-secondary",
					...(effectiveCollapsed ? { hidden: "" } : {}),
				})
				.children(effectiveCollapsed ? null : props.secondary),
		);
}

const SIDEBAR_COMPACT_BREAKPOINT_PX = LAYOUT_TOKENS.compactSheetBreakpointPx;
const SIDEBAR_OVERLAY_BREAKPOINT_PX = LAYOUT_TOKENS.sidebarOverlayBreakpointPx;
const SIDEBAR_MIN_WIDTH_PX = LAYOUT_TOKENS.sidebarMinWidthPx;
const SIDEBAR_MAX_WIDTH_PX = LAYOUT_TOKENS.sidebarMaxWidthPx;
const SIDEBAR_DEFAULT_WIDTH_PX = LAYOUT_TOKENS.sidebarDefaultWidthPx;
export const SIDEBAR_MAIN_FLOOR_PX = 640;
const SIDEBAR_KEYBOARD_STEP_PX = 16;
const INSPECTOR_DOCK_HIDE_PX = LAYOUT_TOKENS.inspectorDockHidePx;
const INSPECTOR_DOCK_SHOW_PX = LAYOUT_TOKENS.inspectorDockShowPx;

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

export function resolveSidebarMode(viewportWidthPx: number): SidebarMode {
	if (viewportWidthPx < SIDEBAR_COMPACT_BREAKPOINT_PX) return "compact-sheet";
	if (viewportWidthPx <= SIDEBAR_OVERLAY_BREAKPOINT_PX) return "overlay";
	return "reserved";
}

export function resolveInspectorDockOpen(currentOpen: boolean, mainWidthPx: number): boolean {
	if (mainWidthPx < INSPECTOR_DOCK_HIDE_PX) return false;
	if (mainWidthPx >= INSPECTOR_DOCK_SHOW_PX) return true;
	return currentOpen;
}

function computeSidebarMaxWidth(
	viewportWidthPx: number,
	mainFloorPx: number = SIDEBAR_MAIN_FLOOR_PX,
): number {
	const byMainFloor = Math.max(SIDEBAR_MIN_WIDTH_PX, viewportWidthPx - mainFloorPx);
	return Math.min(SIDEBAR_MAX_WIDTH_PX, byMainFloor);
}

export function createSidebarState(options: {
	readonly open: boolean;
	readonly viewportWidthPx: number;
	readonly committedWidthPx?: number | undefined;
	readonly mainFloorPx?: number | undefined;
}): SidebarState {
	const mode = resolveSidebarMode(options.viewportWidthPx);
	const committed = clampPx(
		options.committedWidthPx ?? SIDEBAR_DEFAULT_WIDTH_PX,
		SIDEBAR_MIN_WIDTH_PX,
		SIDEBAR_MAX_WIDTH_PX,
	);
	const maxAllowedWidthPx = computeSidebarMaxWidth(options.viewportWidthPx, options.mainFloorPx);
	const renderedWidthPx = clampPx(committed, SIDEBAR_MIN_WIDTH_PX, maxAllowedWidthPx);
	const reservedGridTrackPx = mode === "reserved" && options.open ? renderedWidthPx : 0;
	return {
		open: options.open,
		mode,
		committedWidthPx: committed,
		renderedWidthPx,
		reservedGridTrackPx,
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
	const reservedGridTrackPx = mode === "reserved" && open ? renderedWidthPx : 0;
	return { ...state, open, mode, renderedWidthPx, reservedGridTrackPx, maxAllowedWidthPx };
}

function startSidebarResize(state: SidebarState): SidebarState {
	return {
		...state,
		resizing: true,
		preResizeWidthPx: state.committedWidthPx,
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
		if (state.mode === "overlay" && state.open) {
			return {
				handled: true,
				state: { ...state, open: false, reservedGridTrackPx: 0 },
			};
		}
		return { handled: false, state };
	}
	if (key === "Home") {
		const next = commitSidebarWidth(state, SIDEBAR_MIN_WIDTH_PX, viewportWidthPx, mainFloorPx);
		return {
			handled: true,
			state: {
				...next,
				resizing: true,
				preResizeWidthPx: state.preResizeWidthPx ?? state.committedWidthPx,
			},
		};
	}
	if (key === "End") {
		const next = commitSidebarWidth(state, maxAllowed, viewportWidthPx, mainFloorPx);
		return {
			handled: true,
			state: {
				...next,
				resizing: true,
				preResizeWidthPx: state.preResizeWidthPx ?? state.committedWidthPx,
			},
		};
	}
	if (key === "ArrowRight" || key === "ArrowLeft") {
		const growSign =
			key === "ArrowRight" ? (direction === "rtl" ? -1 : 1) : direction === "rtl" ? 1 : -1;
		const started = state.resizing ? state : startSidebarResize(state);
		const next = commitSidebarWidth(
			started,
			started.renderedWidthPx + growSign * SIDEBAR_KEYBOARD_STEP_PX,
			viewportWidthPx,
			mainFloorPx,
		);
		return { handled: true, state: next };
	}
	return { handled: false, state };
}

interface SidebarProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly state: SidebarState;
	readonly title?: string | undefined;
	readonly direction?: LayoutDirection | undefined;
	readonly railTooltipOpen?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean) => Msg) | undefined;
	readonly onResizeKey?: ((key: string) => Msg) | undefined;
	readonly headerAction?: View.Content<Msg, R>;
	readonly onRailTooltipChange?: ((open: boolean) => Msg) | undefined;
	readonly children: View.Content<Msg, R>;
}

const SidebarOverlayMount = Mount.makeStream(
	"HudsonSidebarOverlay",
	{ args: { active: Schema.Boolean } },
	(node: HTMLElement, args, changes) =>
		Stream.callback<"escape" | "outside-press">((queue) =>
			Effect.gen(function* () {
				let active = args.active;
				let previousFocus: HTMLElement | null = null;
				const doc = node.ownerDocument;
				const focusOverlay = () => {
					const current = doc.activeElement;
					if (
						current instanceof HTMLElement &&
						current !== doc.body &&
						current !== doc.documentElement &&
						!node.contains(current)
					) {
						previousFocus = current;
					}
					const firstFocusable = node.querySelector<HTMLElement>(
						'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
					);
					if (firstFocusable !== null) {
						firstFocusable.focus();
					} else {
						if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1");
						node.focus();
					}
				};
				const restoreFocus = () => {
					if (previousFocus?.isConnected) {
						previousFocus.focus();
						previousFocus = null;
						return;
					}
					previousFocus = null;
					const main = doc.querySelector<HTMLElement>("main");
					if (main !== null) {
						if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
						main.focus();
					}
				};
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						if (active) focusOverlay();
						const abort = new AbortController();
						doc.addEventListener(
							"keydown",
							(event) => {
								if (!active || event.key !== "Escape" || event.defaultPrevented) return;
								if (event.isComposing || event.keyCode === 229) return;
								Queue.offerUnsafe(queue, "escape");
							},
							{ signal: abort.signal },
						);
						doc.addEventListener(
							"pointerdown",
							(event) => {
								if (!active) return;
								const target = event.target;
								if (target instanceof Node && node.contains(target)) return;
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
				yield* Stream.runForEach(changes, (next) =>
					Effect.sync(() => {
						const wasActive = active;
						active = next.active;
						if (!wasActive && active) focusOverlay();
						else if (wasActive && !active) restoreFocus();
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

export function Sidebar<Msg, R = never>(h: Html.H<Msg>, props: SidebarProps<Msg, R>) {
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

	let resizeHandle = h.div.attrs({
		role: "separator",
		tabindex: "0",
		"aria-orientation": "vertical",
		"aria-label": "Resize sidebar",
		"aria-valuemin": String(SIDEBAR_MIN_WIDTH_PX),
		"aria-valuemax": String(props.state.maxAllowedWidthPx),
		"aria-valuenow": String(props.state.renderedWidthPx),
		"data-slot": "sidebar-resize-handle",
	});
	if (onResizeKey !== undefined) {
		resizeHandle = resizeHandle.on(
			"keydown",
			({ key }) =>
				key === "ArrowLeft" ||
				key === "ArrowRight" ||
				key === "Home" ||
				key === "End" ||
				key === "Escape"
					? onResizeKey(key)
					: undefined,
			{ preventDefault: true },
		);
	}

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

	if (props.state.mode === "overlay") {
		const isOverlayOpen = props.state.open;
		const overlayAside = h.aside
			.class("hudson-sidebar", props.className)
			.attrs({
				"data-slot": "sidebar",
				"data-side": "left",
				"data-mode": "overlay",
				"data-sidebar-mode": "overlay",
				"data-open": isOverlayOpen ? "true" : "false",
				"data-reserved-track": "0",
				...(props.direction !== undefined ? { dir: props.direction } : {}),
			})
			.style(
				isOverlayOpen
					? {
							position: "fixed",
							top: "0",
							bottom: "0",
							left: "0",
							width: `${props.state.renderedWidthPx}px`,
							zIndex: "41",
						}
					: { width: "0px" },
			)
			.onMount(
				SidebarOverlayMount({ active: isOverlayOpen }).pipe(
					Mount.map(() => (onOpenChange !== undefined ? onOpenChange(false) : Component.noop)),
				),
			)
			.children(collapsedRail, sidebarContent);

		return h.div
			.attrs({
				"data-slot": "sidebar-overlay-host",
				"data-sidebar-mode": "overlay",
				"data-reserved-track": "0",
			})
			.style({ width: "0px" })
			.children(
				isOverlayOpen
					? h.div
							.attrs({
								"data-slot": "sidebar-overlay-backdrop",
								"data-sidebar-mode": "overlay",
								"aria-hidden": "true",
							})
							.style({
								position: "fixed",
								inset: "0",
								zIndex: "40",
							})
					: null,
				overlayAside,
			);
	}

	return h.aside
		.class("hudson-sidebar", props.className)
		.attrs({
			"data-slot": "sidebar",
			"data-side": "left",
			"data-mode": props.state.mode,
			"data-sidebar-mode": props.state.mode,
			"data-open": props.state.open ? "true" : "false",
			"data-reserved-track": String(props.state.reservedGridTrackPx),
			...(props.direction !== undefined ? { dir: props.direction } : {}),
		})
		.style({
			width: props.state.open ? `${props.state.renderedWidthPx}px` : "0px",
		})
		.children(collapsedRail, sidebarContent);
}

const MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX = 8;
const MESSAGE_SCROLLER_PEEK_PX = 64;
const MESSAGE_SCROLLER_OVERSCAN = 8;
export const MESSAGE_SCROLLER_RESTORE_NEIGHBORS = 25;
export const MESSAGE_SCROLLER_HEIGHT_CACHE_MAX = 1000;
const MESSAGE_SCROLLER_SCROLL_KEYS: ReadonlySet<string> = new Set([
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

function serializeHeightCacheKey(key: HeightCacheKey): string {
	return `${key.datasetGeneration}|${key.rowKey}|${key.rowRevision}|${key.containerWidthBucket}|${key.fontScale}`;
}

export function widthBucketFor(containerWidthPx: number, bucketSizePx = 16): number {
	return Math.max(0, Math.floor(containerWidthPx / bucketSizePx) * bucketSizePx);
}

interface RowHeightCache {
	readonly get: (key: HeightCacheKey) => number | undefined;
	readonly set: (key: HeightCacheKey, heightPx: number) => void;
	readonly has: (key: HeightCacheKey) => boolean;
	readonly size: () => number;
	readonly clear: () => void;
	readonly maxEntries: number;
}

export function createRowHeightCache(
	maxEntries: number = MESSAGE_SCROLLER_HEIGHT_CACHE_MAX,
): RowHeightCache {
	const map = new Map<string, number>();
	return {
		maxEntries,
		get: (key) => {
			const encoded = serializeHeightCacheKey(key);
			const found = map.get(encoded);
			if (found === undefined) return undefined;
			map.delete(encoded);
			map.set(encoded, found);
			return found;
		},
		set: (key, heightPx) => {
			const encoded = serializeHeightCacheKey(key);
			if (map.has(encoded)) map.delete(encoded);
			map.set(encoded, heightPx);
			while (map.size > maxEntries) {
				const oldest = map.keys().next();
				if (oldest.done) break;
				map.delete(oldest.value);
			}
		},
		has: (key) => map.has(serializeHeightCacheKey(key)),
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

interface MessageScrollerController {
	readonly snapshot: () => MessageScrollerSnapshot;
	readonly heightCache: RowHeightCache;
	readonly setRows: (
		rows: readonly ScrollerRowDescriptor[],
		options?: {
			readonly datasetGeneration?: number | undefined;
			readonly preserveAnchor?: boolean | undefined;
		},
	) => MessageScrollerSnapshot;
	readonly prependRows: (prepended: readonly ScrollerRowDescriptor[]) => MessageScrollerSnapshot;
	readonly appendRows: (appended: readonly ScrollerRowDescriptor[]) => MessageScrollerSnapshot;
	readonly measureRow: (rowKey: string, heightPx: number) => MessageScrollerSnapshot;
	readonly resizeViewport: (
		viewportHeightPx: number,
		containerWidthPx: number,
		fontScale?: number,
	) => MessageScrollerSnapshot;
	readonly scrollToRow: (rowKey: string, peekPx?: number) => MessageScrollerSnapshot;
	readonly onUserScroll: (scrollTop: number) => MessageScrollerSnapshot;
	readonly interruptByUserInput: (kind: UserScrollInterruptKind, key?: string) => boolean;
	readonly resumeBottomFollow: () => MessageScrollerSnapshot;
	readonly setPinnedRows: (keys: readonly string[]) => MessageScrollerSnapshot;
}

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
}): MessageScrollerController {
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

	const heightOfRow = (row: ScrollerRowDescriptor): number => {
		const cached = heightCache.get(keyOfRow(row));
		if (cached !== undefined) return cached;
		return row.estimatedHeightPx ?? defaultItemHeightPx;
	};

	const computeOffsets = (): { readonly offsets: number[]; readonly total: number } => {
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
			if ((offsets[mid] ?? 0) <= currentScrollTop) {
				low = mid;
			} else {
				high = mid - 1;
			}
		}
		const row = rows[low];
		if (row === undefined) return null;
		const rowStart = offsets[low] ?? 0;
		return {
			rowKey: row.key,
			rowIndex: low,
			offsetWithinRowPx: Math.max(0, currentScrollTop - rowStart),
		};
	};

	const buildVirtualizerProps = (): Virtualizer.Props => ({
		keys: rows.map((row) => row.key),
		itemSize: defaultItemHeightPx,
		sizes: rows.map((row) => heightOfRow(row)),
		measure: false,
		overscan,
		dataset: String(datasetGeneration),
		followEnd: { threshold: MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX, behavior: "instant" },
	});

	let virtualizerModel: Virtualizer.Model = Virtualizer.init(buildVirtualizerProps());

	const writeScrollTop = (next: number, isAutomated: boolean): void => {
		if (isAutomated && automatedWritesHalted) {
			return;
		}
		const { total } = computeOffsets();
		const clamped = Math.max(0, Math.min(maxScrollTopFor(total), next));
		scrollTop = clamped;
		if (isAutomated) {
			automatedWriteCount += 1;
			options.onWriteScrollTop?.(clamped);
		}
		syncVirtualizerViewport();
	};

	const syncVirtualizerViewport = () => {
		const vProps = buildVirtualizerProps();
		const { total } = computeOffsets();
		const maxScroll = maxScrollTopFor(total);
		const atStart = scrollTop <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX;
		const atEnd = maxScroll - scrollTop <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX;
		const anchor = computeAnchorAt(scrollTop);
		virtualizerModel = Virtualizer.update(
			virtualizerModel,
			vProps,
			Virtualizer.Message.MovedViewport({
				start: scrollTop,
				height: viewportHeightPx,
				anchor:
					anchor === null
						? null
						: { index: anchor.rowIndex, key: anchor.rowKey, offset: anchor.offsetWithinRowPx },
				atStart,
				atEnd,
				overflowing: total > viewportHeightPx,
				length: total,
				scrolled: null,
			}),
		).model;
	};

	const restoreAnchor = (previousAnchor: ScrollAnchorPosition | null): void => {
		if (automatedWritesHalted) return;
		const { offsets, total } = computeOffsets();
		if (anchorMode === "following-bottom") {
			writeScrollTop(maxScrollTopFor(total), true);
			return;
		}
		if (previousAnchor === null) return;
		const nextIndex = rows.findIndex((row) => row.key === previousAnchor.rowKey);
		if (nextIndex === -1) return;
		const rowStart = offsets[nextIndex] ?? 0;
		writeScrollTop(rowStart + previousAnchor.offsetWithinRowPx, true);
	};

	const buildSnapshot = (): MessageScrollerSnapshot => {
		const { offsets, total } = computeOffsets();
		const anchor = computeAnchorAt(scrollTop);
		if (options.mode === "standard") {
			return {
				mode: "standard",
				anchorMode,
				scrollTop,
				viewportHeightPx,
				totalHeightPx: total,
				anchor,
				renderedIndices: rows.map((_, idx) => idx),
				beforeSpacerPx: 0,
				gapSpacers: [],
				afterSpacerPx: 0,
				automatedWritesHalted,
				automatedWriteCount,
				pendingRevealRowKey,
				temporaryRevealRange: null,
			};
		}
		const vPlan = Virtualizer.plan(virtualizerModel, buildVirtualizerProps());
		const indexSet = new Set<number>(vPlan.items);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			if (row !== undefined && (row.pinned === true || pinnedKeys.has(row.key))) {
				indexSet.add(i);
			}
		}
		let temporaryRevealRange: { readonly start: number; readonly end: number } | null = null;
		if (temporaryRevealCenterIndex !== null && rows.length > 0) {
			const half = Math.floor((MESSAGE_SCROLLER_RESTORE_NEIGHBORS - 1) / 2);
			let lo = Math.max(0, temporaryRevealCenterIndex - half);
			const hi = Math.min(rows.length - 1, lo + MESSAGE_SCROLLER_RESTORE_NEIGHBORS - 1);
			lo = Math.max(0, hi - MESSAGE_SCROLLER_RESTORE_NEIGHBORS + 1);
			temporaryRevealRange = { start: lo, end: hi };
			for (let i = lo; i <= hi; i++) indexSet.add(i);
		}
		const renderedIndices = Array.from(indexSet).sort((a, b) => a - b);
		const firstRendered = renderedIndices[0] ?? 0;
		const lastRendered = renderedIndices[renderedIndices.length - 1] ?? -1;
		const beforeSpacerPx = renderedIndices.length === 0 ? total : (offsets[firstRendered] ?? 0);
		const gapSpacers: ScrollerGapSpacer[] = [];
		for (let i = 0; i < renderedIndices.length - 1; i++) {
			const prevIdx = renderedIndices[i];
			const nextIdx = renderedIndices[i + 1];
			if (prevIdx !== undefined && nextIdx !== undefined && nextIdx > prevIdx + 1) {
				const gapHeightPx = Math.max(0, (offsets[nextIdx] ?? 0) - (offsets[prevIdx + 1] ?? 0));
				if (gapHeightPx > 0) {
					gapSpacers.push({
						afterRowIndex: prevIdx,
						beforeRowIndex: nextIdx,
						heightPx: gapHeightPx,
					});
				}
			}
		}
		const afterSpacerPx =
			lastRendered < 0 ? 0 : Math.max(0, total - (offsets[lastRendered + 1] ?? total));
		return {
			mode: "virtual",
			anchorMode,
			scrollTop,
			viewportHeightPx,
			totalHeightPx: total,
			anchor,
			renderedIndices,
			beforeSpacerPx,
			gapSpacers,
			afterSpacerPx,
			automatedWritesHalted,
			automatedWriteCount,
			pendingRevealRowKey,
			temporaryRevealRange,
		};
	};

	if (anchorMode === "following-bottom") {
		const { total } = computeOffsets();
		scrollTop = maxScrollTopFor(total);
	}
	syncVirtualizerViewport();

	return {
		heightCache,
		snapshot: () => buildSnapshot(),
		setRows: (nextRows, setOptions) => {
			const prevAnchor = computeAnchorAt(scrollTop);
			if (setOptions?.datasetGeneration !== undefined) {
				datasetGeneration = setOptions.datasetGeneration;
			}
			rows = [...nextRows];
			if (setOptions?.preserveAnchor !== false) {
				restoreAnchor(prevAnchor);
			} else {
				syncVirtualizerViewport();
			}
			return buildSnapshot();
		},
		prependRows: (prepended) => {
			if (prepended.length === 0) return buildSnapshot();
			const prevAnchor = computeAnchorAt(scrollTop);
			rows = [...prepended, ...rows];
			if (temporaryRevealCenterIndex !== null) {
				temporaryRevealCenterIndex += prepended.length;
			}
			restoreAnchor(prevAnchor);
			return buildSnapshot();
		},
		appendRows: (appended) => {
			if (appended.length === 0) return buildSnapshot();
			const prevAnchor = computeAnchorAt(scrollTop);
			rows = [...rows, ...appended];
			restoreAnchor(prevAnchor);
			return buildSnapshot();
		},
		measureRow: (rowKey, heightPx) => {
			const prevAnchor = computeAnchorAt(scrollTop);
			const row = rows.find((item) => item.key === rowKey);
			if (row !== undefined) {
				heightCache.set(keyOfRow(row), heightPx);
			}
			restoreAnchor(prevAnchor);
			return buildSnapshot();
		},
		resizeViewport: (nextViewportHeightPx, nextContainerWidthPx, nextFontScale) => {
			const prevAnchor = computeAnchorAt(scrollTop);
			viewportHeightPx = nextViewportHeightPx;
			containerWidthPx = nextContainerWidthPx;
			if (nextFontScale !== undefined) {
				fontScale = nextFontScale;
			}
			restoreAnchor(prevAnchor);
			return buildSnapshot();
		},
		scrollToRow: (rowKey, peekPx = MESSAGE_SCROLLER_PEEK_PX) => {
			const idx = rows.findIndex((item) => item.key === rowKey);
			if (idx === -1) return buildSnapshot();
			automatedWritesHalted = false;
			anchorMode = "settling-jump";
			pendingRevealRowKey = rowKey;
			temporaryRevealCenterIndex = idx;
			const { offsets } = computeOffsets();
			const targetTop = Math.max(0, (offsets[idx] ?? 0) - peekPx);
			writeScrollTop(targetTop, true);
			anchorMode = "anchored-to-message";
			return buildSnapshot();
		},
		onUserScroll: (nextScrollTop) => {
			const { total } = computeOffsets();
			const maxScroll = maxScrollTopFor(total);
			scrollTop = Math.max(0, Math.min(maxScroll, nextScrollTop));
			temporaryRevealCenterIndex = null;
			pendingRevealRowKey = null;
			const distFromBottom = maxScroll - scrollTop;
			if (distFromBottom <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX) {
				anchorMode = "following-bottom";
				automatedWritesHalted = false;
			} else {
				anchorMode = "free-scrolling";
			}
			syncVirtualizerViewport();
			return buildSnapshot();
		},
		interruptByUserInput: (kind, key) => {
			// invariant(04-hudson-ui): halt all automated scroll writes immediately on user scroll input
			if (kind === "keydown" && (key === undefined || !MESSAGE_SCROLLER_SCROLL_KEYS.has(key))) {
				return false;
			}
			const { total } = computeOffsets();
			if (maxScrollTopFor(total) <= MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX) {
				return false;
			}
			automatedWritesHalted = true;
			pendingRevealRowKey = null;
			temporaryRevealCenterIndex = null;
			if (anchorMode === "settling-jump" || anchorMode === "following-bottom") {
				anchorMode = "free-scrolling";
			}
			virtualizerModel = Virtualizer.update(
				virtualizerModel,
				buildVirtualizerProps(),
				Virtualizer.Message.ScrolledByUser(),
			).model;
			return true;
		},
		resumeBottomFollow: () => {
			automatedWritesHalted = false;
			anchorMode = "following-bottom";
			temporaryRevealCenterIndex = null;
			pendingRevealRowKey = null;
			const { total } = computeOffsets();
			writeScrollTop(maxScrollTopFor(total), true);
			return buildSnapshot();
		},
		setPinnedRows: (keys) => {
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
				let expectedProgrammaticTop: number | null = null;

				const applyScrollTop = (nextTop: number) => {
					if (halted) return;
					expectedProgrammaticTop = nextTop;
					node.scrollTop = nextTop;
					if (Math.abs(node.scrollTop - nextTop) > 1) {
						expectedProgrammaticTop = node.scrollTop;
					}
				};

				yield* Effect.acquireRelease(
					Effect.sync(() => {
						applyScrollTop(args.scrollTop);
						const abort = new AbortController();
						const halt = (kind: UserScrollInterruptKind, key?: string) => {
							halted = true;
							expectedProgrammaticTop = null;
							Queue.offerUnsafe(queue, { _tag: "UserInterrupt", kind, key });
						};
						node.addEventListener("wheel", () => halt("wheel"), {
							passive: true,
							signal: abort.signal,
						});
						node.addEventListener("pointerdown", () => halt("pointerdown"), {
							signal: abort.signal,
						});
						node.addEventListener("touchstart", () => halt("touchstart"), {
							passive: true,
							signal: abort.signal,
						});
						node.addEventListener(
							"keydown",
							(event) => {
								if (MESSAGE_SCROLLER_SCROLL_KEYS.has(event.key)) {
									halt("keydown", event.key);
								}
							},
							{ signal: abort.signal },
						);
						node.addEventListener(
							"scroll",
							() => {
								// external(Chromium async scroll event): native scroll fires asynchronously after programmatic scrollTop assignment
								if (
									expectedProgrammaticTop !== null &&
									Math.abs(node.scrollTop - expectedProgrammaticTop) <= 1
								) {
									expectedProgrammaticTop = null;
									return;
								}
								expectedProgrammaticTop = null;
								Queue.offerUnsafe(queue, { _tag: "UserScroll", scrollTop: node.scrollTop });
							},
							{ passive: true, signal: abort.signal },
						);
						return () => abort.abort();
					}),
					(cleanup) => Effect.sync(cleanup),
				);

				yield* Stream.runForEach(changes, (next) =>
					Effect.sync(() => {
						if (next.automatedWritesHalted) {
							halted = true;
							return;
						}
						if (next.automatedWriteCount > lastWriteCount) {
							halted = false;
							lastWriteCount = next.automatedWriteCount;
							applyScrollTop(next.scrollTop);
							return;
						}
						if (!halted && node.scrollTop !== next.scrollTop) {
							applyScrollTop(next.scrollTop);
						}
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

interface MessageScrollerProps<Msg, R = never> {
	readonly snapshot: MessageScrollerSnapshot;
	readonly rows: readonly ScrollerRowDescriptor[];
	readonly renderRow: (row: ScrollerRowDescriptor, index: number) => View.Content<Msg, R>;
	readonly className?: string | undefined;
	readonly onJumpToBottom?: Msg | undefined;
	readonly onUserInterrupt?: ((kind: UserScrollInterruptKind, key?: string) => Msg) | undefined;
	readonly onUserScroll?: ((scrollTop: number) => Msg) | undefined;
}

export function MessageScroller<Msg, R = never>(
	h: Html.H<Msg>,
	props: MessageScrollerProps<Msg, R>,
) {
	const snap = props.snapshot;
	const onUserInterrupt = props.onUserInterrupt;
	const onUserScroll = props.onUserScroll;
	const gapByBeforeIndex = new Map<number, ScrollerGapSpacer>();
	for (const gap of snap.gapSpacers) {
		gapByBeforeIndex.set(gap.beforeRowIndex, gap);
	}
	const renderedItems = snap.renderedIndices.flatMap((idx) => {
		const row = props.rows[idx];
		if (row === undefined) return [];
		const gap = gapByBeforeIndex.get(idx);
		const gapNode =
			gap !== undefined && gap.heightPx > 0
				? [
						h.div
							.attrs({
								"data-slot": "message-scroller-spacer-gap",
								"data-after-index": String(gap.afterRowIndex),
								"data-before-index": String(gap.beforeRowIndex),
								"aria-hidden": "true",
							})
							.style({ height: `${gap.heightPx}px` }),
					]
				: [];
		const rowNode = h.div
			.attrs({
				"data-slot": "message-scroller-item",
				"data-row-key": row.key,
				"data-row-index": String(idx),
			})
			.children(props.renderRow(row, idx));
		return [...gapNode, rowNode];
	});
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
				.style({
					overflowY: "auto",
					...(snap.viewportHeightPx > 0
						? { height: `${snap.viewportHeightPx}px`, maxHeight: "100%" }
						: {}),
				})
				.onMount(
					MessageScrollerMount({
						scrollTop: snap.scrollTop,
						automatedWritesHalted: snap.automatedWritesHalted,
						automatedWriteCount: snap.automatedWriteCount,
					}).pipe(
						Mount.map((ev) => {
							if (ev._tag === "UserInterrupt") {
								return onUserInterrupt !== undefined
									? onUserInterrupt(ev.kind, ev.key)
									: Component.noop;
							}
							return onUserScroll !== undefined ? onUserScroll(ev.scrollTop) : Component.noop;
						}),
					),
				)
				.children(
					snap.beforeSpacerPx > 0
						? h.div
								.attrs({ "data-slot": "message-scroller-spacer-before", "aria-hidden": "true" })
								.style({ height: `${snap.beforeSpacerPx}px` })
						: null,
					renderedItems,
					snap.afterSpacerPx > 0
						? h.div
								.attrs({ "data-slot": "message-scroller-spacer-after", "aria-hidden": "true" })
								.style({ height: `${snap.afterSpacerPx}px` })
						: null,
				),
			snap.anchorMode !== "following-bottom" &&
				snap.totalHeightPx - snap.viewportHeightPx - snap.scrollTop >
					MESSAGE_SCROLLER_BOTTOM_THRESHOLD_PX &&
				props.onJumpToBottom !== undefined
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

interface ConnectedViewerEntry {
	readonly id: string;
	readonly kind: "iframe" | "terminal" | "diff" | "pdf" | "custom";
	readonly element: HTMLElement;
	readonly placement: ViewerPlacement;
	readonly bounds?: ViewerBounds | undefined;
	readonly onDispose: () => void;
}

export interface ConnectedViewerState {
	readonly id: string;
	readonly kind: ConnectedViewerEntry["kind"];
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

interface InternalViewerRecord {
	readonly id: string;
	readonly kind: ConnectedViewerEntry["kind"];
	readonly element: HTMLElement;
	readonly slotElement: HTMLElement;
	readonly onDispose: () => void;
	placement: ViewerPlacement;
	bounds: ViewerBounds;
	parkedOrder: number | null;
	savedFocus: HTMLElement | null;
	disposed: boolean;
}

const DEFAULT_VIEWER_BOUNDS: ViewerBounds = { top: 0, left: 0, width: 640, height: 480 };
const connectedViewerHostRegistry = new Map<string, ConnectedViewerHostController>();
let nextConnectedViewerHostId = 0;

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
	if (options.shellRoot !== undefined) {
		options.shellRoot.appendChild(hostElement);
	}

	const viewers = new Map<string, InternalViewerRecord>();
	let parkedCounter = 0;

	const applyPlacementStyles = (record: InternalViewerRecord) => {
		const slot = record.slotElement;
		slot.setAttribute("data-placement", record.placement);
		slot.style.position = "fixed";
		slot.style.top = `${record.bounds.top}px`;
		slot.style.left = `${record.bounds.left}px`;
		slot.style.width = `${record.bounds.width}px`;
		slot.style.height = `${record.bounds.height}px`;
		if (record.placement === "parked") {
			slot.style.visibility = "hidden";
			slot.style.pointerEvents = "none";
			slot.setAttribute("inert", "");
			slot.setAttribute("aria-hidden", "true");
		} else {
			slot.style.visibility = "visible";
			slot.style.pointerEvents = "auto";
			slot.removeAttribute("inert");
			slot.removeAttribute("aria-hidden");
		}
	};

	const toPublic = (record: InternalViewerRecord): ConnectedViewerState => ({
		id: record.id,
		kind: record.kind,
		placement: record.placement,
		element: record.element,
		slotElement: record.slotElement,
		bounds: record.bounds,
		parkedOrder: record.parkedOrder,
	});

	const disposeRecord = (record: InternalViewerRecord): boolean => {
		if (record.disposed) return false;
		record.disposed = true;
		viewers.delete(record.id);
		if (record.slotElement.parentElement === hostElement) {
			hostElement.removeChild(record.slotElement);
		}
		record.onDispose();
		return true;
	};

	const enforceParkedCap = () => {
		const parked = Array.from(viewers.values())
			.filter((record) => record.placement === "parked")
			.sort((a, b) => (a.parkedOrder ?? 0) - (b.parkedOrder ?? 0));
		while (parked.length > maxParked) {
			const victim = parked.shift();
			if (victim !== undefined) disposeRecord(victim);
		}
	};

	const transitionPlacement = (
		record: InternalViewerRecord,
		placement: ViewerPlacement,
		bounds?: ViewerBounds,
	): ConnectedViewerState => {
		const previousPlacement = record.placement;
		if (previousPlacement !== "parked" && placement === "parked") {
			const active = doc.activeElement;
			record.savedFocus =
				active instanceof HTMLElement && record.slotElement.contains(active) ? active : null;
		}
		record.placement = placement;
		if (bounds !== undefined) {
			record.bounds = bounds;
		}
		if (placement === "parked") {
			if (previousPlacement !== "parked" || record.parkedOrder === null) {
				record.parkedOrder = ++parkedCounter;
			}
		} else {
			record.parkedOrder = null;
		}
		applyPlacementStyles(record);
		if (placement === "parked") {
			enforceParkedCap();
		} else if (
			previousPlacement === "parked" &&
			record.savedFocus !== null &&
			record.savedFocus.isConnected
		) {
			record.savedFocus.focus();
		}
		return toPublic(record);
	};

	const controller: ConnectedViewerHostController = {
		hostId,
		hostElement,
		mount: (entry) => {
			const existing = viewers.get(entry.id);
			if (existing !== undefined) {
				return transitionPlacement(existing, entry.placement, entry.bounds);
			}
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
			if (entry.placement === "parked") {
				enforceParkedCap();
			}
			return toPublic(record);
		},
		setPlacement: (id, placement, bounds) => {
			const record = viewers.get(id);
			if (record === undefined) return null;
			return transitionPlacement(record, placement, bounds);
		},
		close: (id) => {
			const record = viewers.get(id);
			if (record === undefined) return false;
			return disposeRecord(record);
		},
		disposeAll: () => {
			for (const record of Array.from(viewers.values())) {
				disposeRecord(record);
			}
			connectedViewerHostRegistry.delete(hostId);
		},
		get: (id) => {
			const record = viewers.get(id);
			return record !== undefined ? toPublic(record) : undefined;
		},
		list: () => Array.from(viewers.values()).map(toPublic),
		parkedCount: () =>
			Array.from(viewers.values()).filter((record) => record.placement === "parked").length,
	};

	connectedViewerHostRegistry.set(hostId, controller);
	return controller;
}

const ViewerBoundsSchema = Schema.Struct({
	top: Schema.Number,
	left: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
});

const ViewerSyncItemSchema = Schema.Struct({
	id: Schema.String,
	placement: Schema.Literals(["dock", "sheet", "maximised", "parked"]),
	bounds: Schema.optional(ViewerBoundsSchema),
});

const ConnectedViewerHostMount = Mount.make(
	"HudsonConnectedViewerHost",
	{
		args: {
			hostId: Schema.optional(Schema.String),
			viewers: Schema.Array(ViewerSyncItemSchema),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			let attachedByMount = false;
			const sync = (next: {
				readonly hostId?: string | undefined;
				readonly viewers: readonly {
					readonly id: string;
					readonly placement: ViewerPlacement;
					readonly bounds?: ViewerBounds | undefined;
				}[];
			}) => {
				if (next.hostId === undefined) return;
				const controller = connectedViewerHostRegistry.get(next.hostId);
				if (controller === undefined) return;
				// invariant(04-hudson-ui): never reparent an already-connected viewer host container, which would reload live iframes
				if (!controller.hostElement.isConnected) {
					node.appendChild(controller.hostElement);
					attachedByMount = true;
				}
				for (const viewer of next.viewers) {
					controller.setPlacement(viewer.id, viewer.placement, viewer.bounds);
				}
			};
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					sync(args);
					return () => {
						if (!attachedByMount || args.hostId === undefined) return;
						const controller = connectedViewerHostRegistry.get(args.hostId);
						if (controller !== undefined && controller.hostElement.parentElement === node) {
							node.removeChild(controller.hostElement);
						}
						attachedByMount = false;
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			);
			yield* Stream.runForEach(changes, (next) => Effect.sync(() => sync(next)));
			return Component.noop;
		}),
);

interface ConnectedViewerHostViewProps {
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
}

export function ConnectedViewerHost<Msg>(h: Html.H<Msg>, props: ConnectedViewerHostViewProps) {
	const hostId = props.controller?.hostId ?? props.hostId;
	const syncViewers = props.viewers.map((viewer) => ({
		id: viewer.id,
		placement: viewer.placement,
		bounds: viewer.bounds,
	}));
	return h.div
		.class("hudson-connected-viewer-host", props.className)
		.attrs({
			"data-slot": "connected-viewer-host-root",
			...(hostId !== undefined ? { "data-host-id": hostId } : {}),
		})
		.onMount(
			ConnectedViewerHostMount({
				hostId,
				viewers: syncViewers,
			}),
		)
		.children(
			hostId !== undefined
				? null
				: props.viewers.map((viewer) =>
						h.div
							.attrs({
								"data-slot": "connected-viewer-slot",
								"data-viewer-id": viewer.id,
								"data-viewer-kind": viewer.kind,
								"data-placement": viewer.placement,
								...(viewer.placement === "parked" ? { inert: "", "aria-hidden": "true" } : {}),
							})
							.style(
								viewer.bounds !== undefined
									? {
											position: "fixed",
											top: `${viewer.bounds.top}px`,
											left: `${viewer.bounds.left}px`,
											width: `${viewer.bounds.width}px`,
											height: `${viewer.bounds.height}px`,
										}
									: {},
							)
							.children(
								h.div.attr("data-slot", "viewer-chrome-label").children(
									renderIcon(h, viewer.kind === "terminal" ? "terminal" : "panel-right", {
										size: 14,
									}),
									viewer.title,
								),
							),
					),
		);
}
