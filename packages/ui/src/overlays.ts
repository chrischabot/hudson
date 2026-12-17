import * as Component from "@effect/ui/Component";
import * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import * as UiSchema from "@effect/ui/UiSchema";
import type * as View from "@effect/ui/View";
import {
	type DialogDismissReason,
	type DrawerDismissReason,
	type DrawerSnapPoint,
	type DrawerSwipeDirection,
	Dialog as KitDialog,
	Drawer as KitDrawer,
	Toaster as KitToaster,
	ToasterRelay as KitToasterRelay,
	ToastProvider as KitToastProvider,
	type ToastData,
} from "@effect/ui-kit";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type IconName, renderIcon } from "./icons.ts";
import { Button } from "./primitives.ts";

type SheetSide = "left" | "right" | "bottom";

interface SheetProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly id?: string | undefined;
	readonly open: boolean;
	readonly side: SheetSide;
	readonly title: string;
	readonly description?: string | undefined;
	readonly triggerLabel?: string | undefined;
	readonly triggerIcon?: IconName | undefined;
	readonly closeLabel?: string | undefined;
	readonly modal?: boolean | undefined;
	readonly topLayer?: boolean | undefined;
	readonly historyBacked?: boolean | undefined;
	readonly className?: string | undefined;
	readonly footer?: View.Content<Msg, R> | undefined;
	readonly onOpenChange?: ((open: boolean, reason?: DialogDismissReason) => Msg) | undefined;
	readonly children: View.Content<Msg, R>;
}

interface OverlayBackEntry {
	readonly id: string;
	readonly historyBacked: boolean;
	readonly onBack: (source: "close-watcher" | "popstate") => void;
}

interface OverlayBackCoordinator {
	readonly push: (entry: OverlayBackEntry) => void;
	readonly remove: (id: string) => void;
	readonly consumeBack: (
		source: "close-watcher" | "popstate",
		cycleToken?: string | number,
	) => string | null;
	readonly activeIds: () => readonly string[];
	readonly topHistoryBackedId?: () => string | null;
	readonly topIsHistoryBacked?: () => boolean;
}

export function createOverlayBackCoordinator(): OverlayBackCoordinator {
	const stack: OverlayBackEntry[] = [];
	let pendingPairedPopstate = false;
	let lastCycleToken: string | number | null = null;

	return {
		push: (entry) => {
			const existing = stack.findIndex((item) => item.id === entry.id);
			if (existing !== -1) stack.splice(existing, 1);
			pendingPairedPopstate = false;
			stack.push(entry);
		},
		remove: (id) => {
			const idx = stack.findIndex((item) => item.id === id);
			if (idx !== -1) stack.splice(idx, 1);
		},
		consumeBack: (source, cycleToken) => {
			// invariant(04-hudson-ui): guarantee native CloseWatcher and router history never double-consume one Back action
			if (cycleToken !== undefined && cycleToken === lastCycleToken) {
				return null;
			}
			const top = stack[stack.length - 1];
			if (top === undefined) {
				pendingPairedPopstate = false;
				return null;
			}
			if (source === "popstate" && pendingPairedPopstate) {
				pendingPairedPopstate = false;
				if (cycleToken !== undefined) lastCycleToken = cycleToken;
				return null;
			}
			if (source === "close-watcher") {
				pendingPairedPopstate = true;
				queueMicrotask(() => {
					pendingPairedPopstate = false;
				});
			}
			if (cycleToken !== undefined) lastCycleToken = cycleToken;
			stack.pop();
			top.onBack(source);
			return top.id;
		},
		activeIds: () => stack.map((item) => item.id),
		topHistoryBackedId: () => {
			for (let i = stack.length - 1; i >= 0; i--) {
				const item = stack[i];
				if (item?.historyBacked) return item.id;
			}
			return null;
		},
		topIsHistoryBacked: () => stack[stack.length - 1]?.historyBacked === true,
	};
}

interface CloseWatcherLike extends EventTarget {
	readonly destroy: () => void;
}

interface WindowWithCloseWatcher extends Window {
	readonly CloseWatcher?: new () => CloseWatcherLike;
}

interface DocumentBackHost {
	readonly coordinator: OverlayBackCoordinator;
	popstateAbort: AbortController | null;
	ignoredSyntheticPopstates: number;
}

const documentBackHosts = new WeakMap<Document, DocumentBackHost>();

function getDocumentBackHost(doc: Document): DocumentBackHost {
	let host = documentBackHosts.get(doc);
	if (host === undefined) {
		host = {
			coordinator: createOverlayBackCoordinator(),
			popstateAbort: null,
			ignoredSyntheticPopstates: 0,
		};
		documentBackHosts.set(doc, host);
	}
	return host;
}

export function getOverlayBackCoordinator(doc: Document): OverlayBackCoordinator {
	return getDocumentBackHost(doc).coordinator;
}

const OverlayBackMount = Mount.makeStream(
	"HudsonOverlayBack",
	{
		args: {
			id: Schema.String,
			historyBacked: Schema.Boolean,
		},
	},
	(node: HTMLElement, args) =>
		Stream.callback<"close-watcher">((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const doc = node.ownerDocument;
					const win = doc.defaultView as WindowWithCloseWatcher | null;
					const host = getDocumentBackHost(doc);
					let closedByPopstate = false;
					if (host.popstateAbort === null && win !== null) {
						const abort = new AbortController();
						win.addEventListener(
							"popstate",
							() => {
								if (host.ignoredSyntheticPopstates > 0) {
									host.ignoredSyntheticPopstates -= 1;
									return;
								}
								const topWasHistoryBacked = host.coordinator.topIsHistoryBacked?.() ?? false;
								const consumedId = host.coordinator.consumeBack("popstate");
								if (consumedId !== null && !topWasHistoryBacked) {
									const remainingHistoryId = host.coordinator.topHistoryBackedId?.() ?? null;
									if (remainingHistoryId !== null && typeof win.history?.pushState === "function") {
										try {
											win.history.pushState({ __hudsonOverlayBack: remainingHistoryId }, "");
										} catch {}
									}
								}
							},
							{ signal: abort.signal },
						);
						host.popstateAbort = abort;
					}
					if (args.historyBacked && win !== null && typeof win.history?.pushState === "function") {
						try {
							win.history.pushState({ __hudsonOverlayBack: args.id }, "");
						} catch {}
					}
					let watcher: CloseWatcherLike | null = null;
					if (win !== null && typeof win.CloseWatcher === "function") {
						try {
							watcher = new win.CloseWatcher();
							watcher.addEventListener("close", () => {
								host.coordinator.consumeBack("close-watcher");
							});
						} catch {
							watcher = null;
						}
					}
					host.coordinator.push({
						id: args.id,
						historyBacked: args.historyBacked,
						onBack: (source) => {
							if (source === "popstate") closedByPopstate = true;
							Queue.offerUnsafe(queue, "close-watcher");
						},
					});
					return () => {
						host.coordinator.remove(args.id);
						if (watcher !== null) {
							try {
								watcher.destroy();
							} catch {}
						}
						if (
							args.historyBacked &&
							!closedByPopstate &&
							win !== null &&
							typeof win.history?.back === "function"
						) {
							const state = win.history.state as { readonly __hudsonOverlayBack?: unknown } | null;
							if (state?.__hudsonOverlayBack === args.id) {
								host.ignoredSyntheticPopstates += 1;
								try {
									win.history.back();
								} catch {
									host.ignoredSyntheticPopstates = Math.max(0, host.ignoredSyntheticPopstates - 1);
								}
							}
						}
						if (
							host.coordinator.activeIds().length === 0 &&
							host.ignoredSyntheticPopstates === 0 &&
							host.popstateAbort !== null
						) {
							host.popstateAbort.abort();
							host.popstateAbort = null;
						}
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			),
		),
);

export function Sheet<Msg, R = never>(h: Html.H<Msg>, props: SheetProps<Msg, R>) {
	const onOpenChange = props.onOpenChange;
	const backId = props.id ?? props.key ?? "hudson-sheet";
	return KitDialog(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			id: props.id,
			open: props.open,
			modal: props.modal ?? true,
			topLayer: props.topLayer,
		},
		onEmit: {
			RequestedOpen: () => (onOpenChange !== undefined ? onOpenChange(true) : undefined),
			RequestedClose: ({ reason }) =>
				onOpenChange !== undefined ? onOpenChange(false, reason) : undefined,
			Settled: () => undefined,
		},
		view: (dialog) =>
			h.div
				.class("hudson-sheet", props.className)
				.attrs({
					"data-slot": "sheet",
					"data-side": props.side,
					...(props.historyBacked === true ? { "data-history-backed": "true" } : {}),
				})
				.children(
					props.triggerLabel !== undefined
						? dialog
								.trigger(
									h.button.attrs({
										"data-slot": "sheet-trigger",
										type: "button",
										"aria-label": props.triggerLabel,
									}),
								)
								.children(props.triggerIcon ? renderIcon(h, props.triggerIcon) : props.triggerLabel)
						: null,
					dialog.portal(h.div.attr("data-slot", "sheet-portal"))?.children(
						dialog.backdrop(h.div.attr("data-slot", "sheet-overlay")),
						dialog.viewport(h.div.attr("data-slot", "sheet-viewport")).children(
							dialog
								.popup(
									h.div.attrs({
										"data-slot": "sheet-popup",
										"data-side": props.side,
									}),
								)
								.children(
									h.span
										.attrs({ "data-slot": "overlay-back-anchor", "aria-hidden": "true" })
										.style({ display: "none" })
										.onMount(
											OverlayBackMount({
												id: backId,
												historyBacked: props.historyBacked === true,
											}).pipe(
												Mount.map((reason) =>
													onOpenChange !== undefined ? onOpenChange(false, reason) : Component.noop,
												),
											),
										),
									h.div.attr("data-slot", "sheet-header").children(
										dialog.title(h.h2.attr("data-slot", "sheet-title")).children(props.title),
										props.description !== undefined
											? dialog
													.description(h.p.attr("data-slot", "sheet-description"))
													.children(props.description)
											: null,
										dialog
											.close(
												h.button.attrs({
													"data-slot": "sheet-close",
													"aria-label": props.closeLabel ?? "Close sheet",
													type: "button",
												}),
											)
											.children(renderIcon(h, "close", { size: 16 })),
									),
									h.div.attr("data-slot", "sheet-body").children(props.children),
									props.footer !== undefined
										? h.div.attr("data-slot", "sheet-footer").children(props.footer)
										: null,
								),
						),
					),
				),
	});
}

interface DrawerProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly id?: string | undefined;
	readonly open: boolean;
	readonly title: string;
	readonly description?: string | undefined;
	readonly triggerLabel?: string | undefined;
	readonly swipeDirection?: DrawerSwipeDirection | undefined;
	readonly snapPoints?: readonly DrawerSnapPoint[] | undefined;
	readonly snapPoint?: DrawerSnapPoint | null | undefined;
	readonly virtualKeyboard?: boolean | undefined;
	readonly historyBacked?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean, reason?: DrawerDismissReason) => Msg) | undefined;
	readonly onSnapChange?: ((snapPoint: DrawerSnapPoint) => Msg) | undefined;
	readonly children: View.Content<Msg, R>;
}

export function Drawer<Msg, R = never>(h: Html.H<Msg>, props: DrawerProps<Msg, R>) {
	const onOpenChange = props.onOpenChange;
	const onSnapChange = props.onSnapChange;
	const swipeDirection = props.swipeDirection ?? "down";
	const horizontalAxis = swipeDirection === "left" || swipeDirection === "right";
	const backId = props.id ?? props.key ?? "hudson-drawer";
	return KitDrawer(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			id: props.id,
			open: props.open,
			swipeDirection,
			snapPoints: props.snapPoints !== undefined ? [...props.snapPoints] : undefined,
			snapPoint: props.snapPoint,
			virtualKeyboard: props.virtualKeyboard ?? true,
		},
		onEmit: {
			RequestedOpen: () => (onOpenChange !== undefined ? onOpenChange(true) : undefined),
			RequestedClose: ({ reason }) =>
				onOpenChange !== undefined ? onOpenChange(false, reason) : undefined,
			Snapped: ({ snapPoint }) =>
				onSnapChange !== undefined ? onSnapChange(snapPoint) : undefined,
			Settled: () => undefined,
		},
		view: (drawer) =>
			h.div
				.class("hudson-drawer", props.className)
				.attrs({
					"data-slot": "drawer",
					...(props.historyBacked === true ? { "data-history-backed": "true" } : {}),
				})
				.children(
					props.triggerLabel !== undefined
						? drawer
								.trigger(h.button.attrs({ "data-slot": "drawer-trigger", type: "button" }))
								.children(props.triggerLabel)
						: null,
					drawer.portal(h.div.attr("data-slot", "drawer-portal"))?.children(
						drawer.backdrop(h.div.attr("data-slot", "drawer-overlay")),
						drawer.viewport(h.div.attr("data-slot", "drawer-viewport")).children(
							drawer
								.popup(
									h.div
										.attrs({
											"data-slot": "drawer-popup",
											"data-swipe-axis": horizontalAxis ? "horizontal" : "vertical",
										})
										.style({ touchAction: horizontalAxis ? "pan-y" : "pan-x" }),
								)
								.children(
									h.span
										.attrs({ "data-slot": "overlay-back-anchor", "aria-hidden": "true" })
										.style({ display: "none" })
										.onMount(
											OverlayBackMount({
												id: backId,
												historyBacked: props.historyBacked === true,
											}).pipe(
												Mount.map((reason) =>
													onOpenChange !== undefined ? onOpenChange(false, reason) : Component.noop,
												),
											),
										),
									props.snapPoints !== undefined && props.snapPoints.length > 1
										? drawer
												.snapTrigger(
													h.button.attrs({
														"data-slot": "drawer-snap-trigger",
														"aria-label": "Cycle drawer height",
														type: "button",
													}),
												)
												.children(h.span.attr("data-slot", "drawer-grabber"))
										: null,
									h.div.attr("data-slot", "drawer-header").children(
										drawer.title(h.h2.attr("data-slot", "drawer-title")).children(props.title),
										drawer
											.close(
												h.button.attrs({
													"data-slot": "drawer-close",
													"aria-label": "Close drawer",
													title: "Close",
													type: "button",
												}),
											)
											.children(renderIcon(h, "close", { size: 16 })),
									),
									props.description !== undefined
										? drawer
												.description(h.p.attr("data-slot", "drawer-description"))
												.children(props.description)
										: null,
									drawer
										.content(h.div.attr("data-slot", "drawer-content"))
										.children(props.children),
								),
						),
					),
				),
	});
}

const COMPACT_DRAWER_THRESHOLDS = {
	dismissRatio: 0.4,
	dismissVelocityPxPerMs: 0.11,
	velocityWindowMs: 100,
	directionTravelPx: 8,
	rubberBandResistance: 0.35,
	rubberBandLimitPx: 28,
	minExitMs: 150,
	bottomMaxExitMs: 350,
	inspectorMaxExitMs: 300,
	minExitSpeedPxPerMs: 0.9,
} as const;

const COMPACT_DRAWER_IGNORE_SELECTOR =
	'button,a,input,textarea,select,[role="button"],[role="slider"],[contenteditable="true"],[contenteditable=""],[data-swipe-ignore]';

interface CompactSwipeSample {
	readonly position: number;
	readonly time: number;
}

export function sampleCompactSwipe(
	samples: CompactSwipeSample[],
	position: number,
	timeMs: number,
): void {
	samples.push({ position, time: timeMs });
	const cutoff = timeMs - COMPACT_DRAWER_THRESHOLDS.velocityWindowMs;
	while (samples.length > 1 && (samples[0]?.time ?? timeMs) < cutoff) {
		samples.shift();
	}
}

export function computeSwipeVelocity(samples: readonly CompactSwipeSample[]): number {
	const first = samples[0];
	const last = samples[samples.length - 1];
	if (first === undefined || last === undefined || last.time <= first.time) {
		return 0;
	}
	return (last.position - first.position) / (last.time - first.time);
}

export function shouldDismissCompactSwipe(
	samples: readonly CompactSwipeSample[],
	offsetPx: number,
	extentPx: number,
): boolean {
	// invariant(04-hudson-ui): dismiss strictly when dragged extent > 40% OR release velocity > 0.11 px/ms
	if (extentPx <= 0) return false;
	const ratio = offsetPx / extentPx;
	if (ratio > COMPACT_DRAWER_THRESHOLDS.dismissRatio) return true;
	return computeSwipeVelocity(samples) > COMPACT_DRAWER_THRESHOLDS.dismissVelocityPxPerMs;
}

export function computeRubberBand(
	overshootPx: number,
	limitPx: number = COMPACT_DRAWER_THRESHOLDS.rubberBandLimitPx,
): number {
	if (overshootPx <= 0) return 0;
	const resistance = overshootPx * COMPACT_DRAWER_THRESHOLDS.rubberBandResistance;
	return (resistance * limitPx) / (limitPx + resistance);
}

export function computeCompactBackdropOpacity(offsetPx: number, extentPx: number): number {
	if (extentPx <= 0) return 1;
	return Math.max(0, Math.min(1, 1 - Math.max(0, offsetPx) / extentPx));
}

export function computeCompactExitDurationMs(
	remainingPx: number,
	velocityPxPerMs: number,
	inspector: boolean,
	reducedMotion: boolean,
): number {
	if (reducedMotion) return 0;
	const speed = Math.max(velocityPxPerMs, COMPACT_DRAWER_THRESHOLDS.minExitSpeedPxPerMs);
	const maxMs = inspector
		? COMPACT_DRAWER_THRESHOLDS.inspectorMaxExitMs
		: COMPACT_DRAWER_THRESHOLDS.bottomMaxExitMs;
	return Math.round(
		Math.min(
			maxMs,
			Math.max(COMPACT_DRAWER_THRESHOLDS.minExitMs, Math.max(0, remainingPx) / speed),
		),
	);
}

function isReducedMotionActive(doc: Document): boolean {
	const motion = doc.documentElement?.dataset.motion;
	if (motion === "reduce" || motion === "reduced") return true;
	const win = doc.defaultView;
	if (win !== null && typeof win.matchMedia === "function") {
		return win.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
	}
	return false;
}

function isInteractiveSwipeTarget(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest(COMPACT_DRAWER_IGNORE_SELECTOR) !== null;
}

function hasScrolledAncestor(
	target: EventTarget | null,
	boundary: HTMLElement,
	axis: "vertical" | "horizontal" = "vertical",
): boolean {
	let node: Element | null = target instanceof Element ? target : null;
	while (node !== null) {
		if (node instanceof HTMLElement) {
			if (axis === "horizontal") {
				if (Math.abs(node.scrollLeft) > 0) return true;
			} else if (node.scrollTop > 0) {
				return true;
			}
		}
		if (node === boundary) break;
		node = node.parentElement;
	}
	return axis === "horizontal" ? Math.abs(boundary.scrollLeft) > 0 : boundary.scrollTop > 0;
}

interface CompactPointerInput {
	readonly pointerId: number;
	readonly isPrimary: boolean;
	readonly button: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly timeStamp: number;
	readonly target: EventTarget | null;
}

interface CompactDrawerGestureOutcome {
	readonly dismissed: boolean;
	readonly exitDurationMs: number;
	readonly finalOffsetPx: number;
	readonly backdropOpacity: number;
	readonly cancelled: boolean;
}

interface CompactDrawerGestureController {
	readonly isDragging: () => boolean;
	readonly currentOffsetPx: () => number;
	readonly dispose: () => void;
	readonly onPointerDown: (input: CompactPointerInput, fromHandle: boolean) => boolean;
	readonly onPointerMove: (input: CompactPointerInput) => number | null;
	readonly onPointerUp: (input: CompactPointerInput) => CompactDrawerGestureOutcome | null;
	readonly onPointerCancel: (input: CompactPointerInput) => CompactDrawerGestureOutcome | null;
}

interface ActiveCompactDrag {
	readonly pointerId: number;
	readonly startPos: number;
	readonly extentPx: number;
	readonly samples: CompactSwipeSample[];
	offsetPx: number;
}

interface PendingCompactDrag {
	readonly pointerId: number;
	readonly startX: number;
	readonly startY: number;
	readonly originTarget: EventTarget | null;
}

export function createCompactDrawerGestureController(options: {
	readonly popup: HTMLElement;
	readonly backdrop?: HTMLElement | null | undefined;
	readonly inspector: boolean;
	readonly getExtentPx: () => number;
	readonly isReducedMotion?: (() => boolean) | undefined;
	readonly onDismiss: (exitDurationMs: number) => void;
}): CompactDrawerGestureController {
	let active: ActiveCompactDrag | null = null;
	let pending: PendingCompactDrag | null = null;

	const win = options.popup.ownerDocument.defaultView;
	let frame: number | undefined;
	let visualOffset = 0;

	const stopSettling = () => {
		if (frame !== undefined) win?.cancelAnimationFrame(frame);
		frame = undefined;
	};

	const reducedMotion = () =>
		options.isReducedMotion !== undefined
			? options.isReducedMotion()
			: isReducedMotionActive(options.popup.ownerDocument);

	const coordinate = (input: CompactPointerInput) =>
		options.inspector ? input.clientX : input.clientY;

	const applyVisual = (offsetPx: number, extentPx: number) => {
		visualOffset = offsetPx;
		options.popup.style.transform = options.inspector
			? `translate3d(${offsetPx}px,0,0)`
			: `translate3d(0,${offsetPx}px,0)`;
		if (options.backdrop !== undefined && options.backdrop !== null) {
			options.backdrop.style.opacity = String(computeCompactBackdropOpacity(offsetPx, extentPx));
		}
	};

	const resetVisual = () => {
		stopSettling();
		visualOffset = 0;
		options.popup.style.removeProperty("transform");
		options.popup.style.removeProperty("transition");
		options.popup.removeAttribute("data-swiping");
		if (options.backdrop !== undefined && options.backdrop !== null) {
			options.backdrop.style.removeProperty("opacity");
			options.backdrop.style.removeProperty("transition");
		}
	};

	const settle = (
		start: number,
		extent: number,
		velocity: number,
		dismiss: boolean,
		duration: number,
	) => {
		stopSettling();
		options.popup.removeAttribute("data-swiping");
		const target = dismiss ? extent : 0;
		const finish = () => {
			if (dismiss) {
				stopSettling();
				applyVisual(extent, extent);
				options.onDismiss(duration);
			} else resetVisual();
		};
		if (!win || reducedMotion() || start === target) {
			finish();
			return;
		}
		const started = win.performance.now();
		const update = (now: number) => {
			const elapsed = Math.max(0, now - started);
			if (elapsed >= duration || reducedMotion()) {
				finish();
				return;
			}
			const displacement = start - target;
			const decay = (2 * Math.PI) / duration;
			const remaining =
				(displacement + (velocity + decay * displacement) * elapsed) * Math.exp(-decay * elapsed);
			const position = target + remaining;
			applyVisual(
				displacement < 0 ? Math.min(position, target) : Math.max(position, target),
				extent,
			);
			frame = win.requestAnimationFrame(update);
		};
		frame = win.requestAnimationFrame(update);
	};

	const begin = (pointerId: number, position: number, timeStamp: number): boolean => {
		const extentPx = options.getExtentPx();
		if (extentPx <= 0) return false;
		stopSettling();
		const { rubberBandLimitPx, rubberBandResistance } = COMPACT_DRAWER_THRESHOLDS;
		const rawOffset =
			visualOffset >= 0
				? visualOffset
				: (visualOffset * rubberBandLimitPx) /
					(rubberBandResistance * Math.max(1, rubberBandLimitPx + visualOffset));
		active = {
			pointerId,
			startPos: position - rawOffset,
			extentPx,
			samples: [{ position, time: timeStamp }],
			offsetPx: visualOffset,
		};
		options.popup.setAttribute("data-swiping", "");
		options.popup.style.transition = "none";
		if (options.backdrop !== undefined && options.backdrop !== null) {
			options.backdrop.style.transition = "none";
		}
		applyVisual(visualOffset, extentPx);
		return true;
	};

	const updateOffset = (drag: ActiveCompactDrag, position: number): number => {
		const raw = position - drag.startPos;
		const isReduced = reducedMotion();
		const offset =
			raw >= 0
				? Math.min(drag.extentPx, raw)
				: isReduced
					? 0
					: -computeRubberBand(-raw, COMPACT_DRAWER_THRESHOLDS.rubberBandLimitPx);
		drag.offsetPx = offset;
		applyVisual(offset, drag.extentPx);
		return offset;
	};

	const finish = (
		input: CompactPointerInput,
		cancelled: boolean,
	): CompactDrawerGestureOutcome | null => {
		if (pending !== null && pending.pointerId === input.pointerId) {
			pending = null;
		}
		if (active === null || active.pointerId !== input.pointerId) {
			return null;
		}
		const drag = active;
		active = null;
		const pos = coordinate(input);
		const offset = cancelled ? 0 : updateOffset(drag, pos);
		if (!cancelled) {
			sampleCompactSwipe(drag.samples, pos, input.timeStamp);
		}
		const dismissed =
			!cancelled && shouldDismissCompactSwipe(drag.samples, Math.max(0, offset), drag.extentPx);
		const velocity = computeSwipeVelocity(drag.samples);
		const exitDurationMs = dismissed
			? computeCompactExitDurationMs(
					drag.extentPx - offset,
					velocity,
					options.inspector,
					reducedMotion(),
				)
			: 0;
		if (cancelled) resetVisual();
		else settle(offset, drag.extentPx, velocity, dismissed, dismissed ? exitDurationMs : 200);
		return {
			dismissed,
			exitDurationMs,
			finalOffsetPx: dismissed ? drag.extentPx : 0,
			backdropOpacity: dismissed ? 0 : 1,
			cancelled,
		};
	};

	return {
		isDragging: () => active !== null,
		currentOffsetPx: () => visualOffset,
		dispose: resetVisual,
		onPointerDown: (input, fromHandle) => {
			if (active !== null || !input.isPrimary || input.button !== 0) return false;
			if (!fromHandle && isInteractiveSwipeTarget(input.target)) return false;
			if (fromHandle || frame !== undefined) {
				pending = null;
				return begin(input.pointerId, coordinate(input), input.timeStamp);
			}
			pending = {
				pointerId: input.pointerId,
				startX: input.clientX,
				startY: input.clientY,
				originTarget: input.target,
			};
			return true;
		},
		onPointerMove: (input) => {
			if (active !== null) {
				if (active.pointerId !== input.pointerId) return null;
				const pos = coordinate(input);
				sampleCompactSwipe(active.samples, pos, input.timeStamp);
				return updateOffset(active, pos);
			}
			if (pending === null || pending.pointerId !== input.pointerId) return null;
			const dx = input.clientX - pending.startX;
			const dy = input.clientY - pending.startY;
			if (Math.hypot(dx, dy) < COMPACT_DRAWER_THRESHOLDS.directionTravelPx) return null;
			const candidate = pending;
			pending = null;
			if (options.inspector) {
				if (dx <= 0 || Math.abs(dy) > dx) return null;
				if (hasScrolledAncestor(candidate.originTarget, options.popup, "horizontal")) return null;
			} else {
				if (dy <= 0 || Math.abs(dx) > dy) return null;
				if (hasScrolledAncestor(candidate.originTarget, options.popup, "vertical")) return null;
			}
			const started = begin(input.pointerId, coordinate(input), input.timeStamp);
			return started ? 0 : null;
		},
		onPointerUp: (input) => finish(input, false),
		onPointerCancel: (input) => finish(input, true),
	};
}

const CompactDrawerGestureMount = Mount.makeStream(
	"HudsonCompactDrawerGesture",
	{ args: { inspector: Schema.Boolean } },
	(node: HTMLElement, args) =>
		Stream.callback<{ readonly exitDurationMs: number }>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const backdrop = node
						.closest('[data-slot="compact-drawer-portal"]')
						?.querySelector<HTMLElement>('[data-slot="compact-drawer-overlay"]');
					const controller = createCompactDrawerGestureController({
						popup: node,
						backdrop: backdrop ?? null,
						inspector: args.inspector,
						getExtentPx: () => {
							const rect = node.getBoundingClientRect();
							return args.inspector ? rect.width : rect.height;
						},
						onDismiss: (exitDurationMs) => {
							Queue.offerUnsafe(queue, { exitDurationMs });
						},
					});
					const abort = new AbortController();
					let capturedPointerId: number | null = null;
					const toInput = (event: PointerEvent): CompactPointerInput => ({
						pointerId: event.pointerId,
						isPrimary: event.isPrimary,
						button: event.button,
						clientX: event.clientX,
						clientY: event.clientY,
						timeStamp: event.timeStamp,
						target: event.target,
					});
					const captureIfNeeded = (pointerId: number) => {
						if (capturedPointerId === pointerId) return;
						try {
							node.setPointerCapture(pointerId);
							capturedPointerId = pointerId;
						} catch {}
					};
					const releaseIfCaptured = (pointerId: number) => {
						if (capturedPointerId !== pointerId) return;
						capturedPointerId = null;
						try {
							if (typeof node.releasePointerCapture === "function") {
								node.releasePointerCapture(pointerId);
							}
						} catch {}
					};
					node.addEventListener(
						"pointerdown",
						(event) => {
							const fromHandle =
								event.target instanceof Element &&
								event.target.closest('[data-slot="compact-drawer-handle"]') !== null;
							const accepted = controller.onPointerDown(toInput(event), fromHandle);
							if (accepted && controller.isDragging()) {
								captureIfNeeded(event.pointerId);
							}
						},
						{ signal: abort.signal },
					);
					node.addEventListener(
						"pointermove",
						(event) => {
							const wasDragging = controller.isDragging();
							controller.onPointerMove(toInput(event));
							if (!wasDragging && controller.isDragging()) {
								captureIfNeeded(event.pointerId);
							}
						},
						{ signal: abort.signal },
					);
					node.addEventListener(
						"pointerup",
						(event) => {
							controller.onPointerUp(toInput(event));
							releaseIfCaptured(event.pointerId);
						},
						{ signal: abort.signal },
					);
					node.addEventListener(
						"pointercancel",
						(event) => {
							controller.onPointerCancel(toInput(event));
							releaseIfCaptured(event.pointerId);
						},
						{ signal: abort.signal },
					);
					return () => {
						abort.abort();
						controller.dispose();
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			),
		),
);

interface CompactDrawerProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly id?: string | undefined;
	readonly open: boolean;
	readonly inspector?: boolean | undefined;
	readonly title: string;
	readonly description?: string | undefined;
	readonly triggerLabel?: string | undefined;
	readonly showHandle?: boolean | undefined;
	readonly historyBacked?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?:
		| ((open: boolean, reason?: DialogDismissReason | "swipe") => Msg)
		| undefined;
	readonly children: View.Content<Msg, R>;
}

export function CompactDrawer<Msg, R = never>(h: Html.H<Msg>, props: CompactDrawerProps<Msg, R>) {
	const onOpenChange = props.onOpenChange;
	const inspector = props.inspector === true;
	const showHandle = props.showHandle ?? true;
	const backId = props.id ?? props.key ?? "hudson-compact-drawer";
	return KitDialog(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: { id: props.id, open: props.open, modal: true },
		onEmit: {
			RequestedOpen: () => (onOpenChange !== undefined ? onOpenChange(true) : undefined),
			RequestedClose: ({ reason }) =>
				onOpenChange !== undefined ? onOpenChange(false, reason) : undefined,
			Settled: () => undefined,
		},
		view: (dialog) =>
			h.div
				.class("hudson-compact-drawer", props.className)
				.attr("data-slot", "compact-drawer")
				.children(
					props.triggerLabel !== undefined
						? dialog
								.trigger(h.button.attrs({ "data-slot": "compact-drawer-trigger", type: "button" }))
								.children(props.triggerLabel)
						: null,
					dialog.portal(h.div.attr("data-slot", "compact-drawer-portal"))?.children(
						dialog.backdrop(h.div.attr("data-slot", "compact-drawer-overlay")),
						dialog.viewport(h.div.attr("data-slot", "compact-drawer-viewport")).children(
							dialog
								.popup(
									h.div
										.attrs({
											"data-slot": "drawer-popup",
											"data-compact-drawer": inspector ? "inspector" : "bottom",
											"data-swipe-axis": inspector ? "horizontal" : "vertical",
										})
										.style({ touchAction: inspector ? "pan-y" : "pan-x" })
										.onMount(
											CompactDrawerGestureMount({ inspector }).pipe(
												Mount.map(() =>
													onOpenChange !== undefined
														? onOpenChange(false, "swipe")
														: Component.noop,
												),
											),
										),
								)
								.children(
									h.span
										.attrs({ "data-slot": "overlay-back-anchor", "aria-hidden": "true" })
										.style({ display: "none" })
										.onMount(
											OverlayBackMount({
												id: backId,
												historyBacked: props.historyBacked === true,
											}).pipe(
												Mount.map((reason) =>
													onOpenChange !== undefined ? onOpenChange(false, reason) : Component.noop,
												),
											),
										),
									showHandle && !inspector
										? h.div
												.attrs({ "data-slot": "compact-drawer-handle", "aria-hidden": "true" })
												.style({ touchAction: inspector ? "pan-y" : "pan-x" })
												.children(h.span.attr("data-slot", "drawer-grabber"))
										: null,
									h.div.attr("data-slot", "drawer-header").children(
										inspector && showHandle
											? h.div
													.attr("data-slot", "compact-drawer-handle")
													.children(
														h.span.attrs({ "data-slot": "drawer-grabber", "aria-hidden": "true" }),
														dialog
															.title(h.h2.attr("data-slot", "drawer-title"))
															.children(props.title),
													)
											: dialog.title(h.h2.attr("data-slot", "drawer-title")).children(props.title),
										dialog
											.close(
												h.button.attrs({
													type: "button",
													"data-slot": "drawer-close",
													"aria-label": "Close panel",
												}),
											)
											.children(renderIcon(h, "close")),
										props.description !== undefined
											? dialog
													.description(h.p.attr("data-slot", "drawer-description"))
													.children(props.description)
											: null,
									),
									h.div.attr("data-slot", "drawer-body").children(props.children),
								),
						),
					),
				),
	});
}

export const TOAST_MAX_VISIBLE = 2;
export const TOAST_DEFAULT_TIMEOUT_MS = 6000;
const TOAST_ACTION_IGNORE_SELECTOR =
	"button,a,input,textarea,select,[data-toast-action],[data-swipe-ignore]";

type ToastUrgency = "polite" | "assertive";

interface HudsonToastEntry {
	readonly id: string;
	readonly title: string;
	readonly description?: string | undefined;
	readonly type: "default" | "success" | "warning" | "error" | "loading";
	readonly urgency: ToastUrgency;
	readonly timeoutMs: number;
	readonly remainingMs: number;
	readonly actionLabel?: string | undefined;
	readonly limited: boolean;
}

interface ToastLiveRegionAttributes {
	readonly role: "status" | "alert";
	readonly ariaLive: ToastUrgency;
}

export function toastLiveRegionFor(
	type: HudsonToastEntry["type"],
	urgency?: ToastUrgency,
): ToastLiveRegionAttributes {
	const resolved: ToastUrgency =
		urgency ?? (type === "error" || type === "warning" ? "assertive" : "polite");
	return resolved === "assertive"
		? { role: "alert", ariaLive: "assertive" }
		: { role: "status", ariaLive: "polite" };
}

export function shouldStartToastSwipe(target: EventTarget | null): boolean {
	if (target === null) return true;
	if (target instanceof Element && target.closest(TOAST_ACTION_IGNORE_SELECTOR) !== null) {
		return false;
	}
	return true;
}

interface ToastController {
	readonly add: (
		toast: {
			readonly id: string;
			readonly title: string;
			readonly description?: string | undefined;
			readonly type?: HudsonToastEntry["type"] | undefined;
			readonly urgency?: ToastUrgency | undefined;
			readonly timeoutMs?: number | undefined;
			readonly actionLabel?: string | undefined;
		},
		nowMs: number,
	) => readonly HudsonToastEntry[];
	readonly dismiss: (id: string, nowMs: number) => readonly HudsonToastEntry[];
	readonly pause: (nowMs: number) => void;
	readonly resume: (nowMs: number) => void;
	readonly tick: (nowMs: number) => readonly string[];
	readonly snapshot: () => readonly HudsonToastEntry[];
	readonly visible: () => readonly HudsonToastEntry[];
	readonly isPaused: () => boolean;
}

interface InternalToast {
	readonly id: string;
	readonly title: string;
	readonly description?: string | undefined;
	readonly type: HudsonToastEntry["type"];
	readonly urgency: ToastUrgency;
	readonly timeoutMs: number;
	readonly actionLabel?: string | undefined;
	remainingMs: number;
	resumedAtMs: number;
}

export function createToastController(options?: {
	readonly limit?: number | undefined;
	readonly defaultTimeoutMs?: number | undefined;
}): ToastController {
	const limit = options?.limit ?? TOAST_MAX_VISIBLE;
	const defaultTimeoutMs = options?.defaultTimeoutMs ?? TOAST_DEFAULT_TIMEOUT_MS;
	const entries: InternalToast[] = [];
	let paused = false;

	const advanceElapsed = (nowMs: number) => {
		if (paused) return;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry === undefined) continue;
			if (i >= limit) {
				entry.resumedAtMs = nowMs;
				continue;
			}
			if (entry.timeoutMs > 0 && entry.type !== "loading") {
				const delta = Math.max(0, nowMs - entry.resumedAtMs);
				entry.remainingMs = Math.max(0, entry.remainingMs - delta);
				entry.resumedAtMs = nowMs;
			}
		}
	};

	const toSnapshot = (): HudsonToastEntry[] =>
		entries.map((entry, idx) => ({
			id: entry.id,
			title: entry.title,
			description: entry.description,
			type: entry.type,
			urgency: entry.urgency,
			timeoutMs: entry.timeoutMs,
			remainingMs: entry.remainingMs,
			actionLabel: entry.actionLabel,
			limited: idx >= limit,
		}));

	return {
		add: (toast, nowMs) => {
			advanceElapsed(nowMs);
			const type = toast.type ?? "default";
			const timeoutMs =
				toast.timeoutMs !== undefined ? toast.timeoutMs : type === "loading" ? 0 : defaultTimeoutMs;
			const urgency = toastLiveRegionFor(type, toast.urgency).ariaLive;
			const existingIndex = entries.findIndex((item) => item.id === toast.id);
			if (existingIndex !== -1) entries.splice(existingIndex, 1);
			entries.unshift({
				id: toast.id,
				title: toast.title,
				description: toast.description,
				type,
				urgency,
				timeoutMs,
				actionLabel: toast.actionLabel,
				remainingMs: timeoutMs,
				resumedAtMs: nowMs,
			});
			return toSnapshot();
		},
		dismiss: (id, nowMs) => {
			advanceElapsed(nowMs);
			const idx = entries.findIndex((item) => item.id === id);
			if (idx !== -1) entries.splice(idx, 1);
			for (let i = 0; i < Math.min(limit, entries.length); i++) {
				const promoted = entries[i];
				if (promoted !== undefined) promoted.resumedAtMs = nowMs;
			}
			return toSnapshot();
		},
		pause: (nowMs) => {
			if (paused) return;
			advanceElapsed(nowMs);
			paused = true;
		},
		resume: (nowMs) => {
			if (!paused) return;
			paused = false;
			for (const entry of entries) {
				entry.resumedAtMs = nowMs;
			}
		},
		tick: (nowMs) => {
			if (paused) return [];
			advanceElapsed(nowMs);
			const expired: string[] = [];
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (entry === undefined) continue;
				if (
					i < limit &&
					entry.timeoutMs > 0 &&
					entry.type !== "loading" &&
					entry.remainingMs <= 0
				) {
					expired.push(entry.id);
					entries.splice(i, 1);
				}
			}
			for (let i = 0; i < Math.min(limit, entries.length); i++) {
				const promoted = entries[i];
				if (promoted !== undefined) promoted.resumedAtMs = nowMs;
			}
			return expired;
		},
		snapshot: () => toSnapshot(),
		visible: () => toSnapshot().filter((entry) => !entry.limited),
		isPaused: () => paused,
	};
}

const ToastTimerItemSchema = Schema.Struct({
	id: Schema.String,
	timeoutMs: Schema.Number,
	limited: Schema.Boolean,
	ending: Schema.Boolean,
	loading: Schema.Boolean,
});

const HudsonToastTimerMount = Mount.makeStream(
	"HudsonToastTimer",
	{
		args: {
			paused: Schema.Boolean,
			toasts: Schema.Array(ToastTimerItemSchema),
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<string>((queue) =>
			Effect.gen(function* () {
				const scope = yield* Effect.scope;
				const trigger = yield* Queue.unbounded<void>();
				const tracked = new Map<
					string,
					{ remainingMs: number; startedAtMs: number | null; timeoutMs: number; loading: boolean }
				>();
				let currentArgs = args;
				let domHovering = false;
				let domFocused = false;
				let sleepFiber: Fiber.Fiber<void, never> | null = null;

				const isPaused = () => currentArgs.paused || domHovering || domFocused;

				const reconcile = Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (sleepFiber !== null) {
						yield* Fiber.interrupt(sleepFiber);
						sleepFiber = null;
					}
					const activeIds = new Set<string>();
					for (const toast of currentArgs.toasts) {
						if (toast.ending) continue;
						activeIds.add(toast.id);
						const existing = tracked.get(toast.id);
						if (existing === undefined) {
							tracked.set(toast.id, {
								remainingMs: toast.loading ? 0 : toast.timeoutMs,
								startedAtMs: null,
								timeoutMs: toast.timeoutMs,
								loading: toast.loading,
							});
						} else if (
							existing.timeoutMs !== toast.timeoutMs ||
							existing.loading !== toast.loading
						) {
							existing.timeoutMs = toast.timeoutMs;
							existing.loading = toast.loading;
							existing.remainingMs = toast.loading ? 0 : toast.timeoutMs;
							existing.startedAtMs = null;
						}
					}
					for (const id of Array.from(tracked.keys())) {
						if (!activeIds.has(id)) tracked.delete(id);
					}
					for (const entry of tracked.values()) {
						if (entry.startedAtMs !== null) {
							entry.remainingMs = Math.max(
								0,
								entry.remainingMs - Math.max(0, now - entry.startedAtMs),
							);
							entry.startedAtMs = null;
						}
					}
					if (isPaused()) return;
					let minRemaining = Number.POSITIVE_INFINITY;
					for (const toast of currentArgs.toasts) {
						if (toast.ending || toast.limited || toast.loading || toast.timeoutMs <= 0) continue;
						const entry = tracked.get(toast.id);
						if (entry === undefined) continue;
						if (entry.remainingMs <= 0) {
							tracked.delete(toast.id);
							Queue.offerUnsafe(queue, toast.id);
							continue;
						}
						entry.startedAtMs = now;
						if (entry.remainingMs < minRemaining) {
							minRemaining = entry.remainingMs;
						}
					}
					if (Number.isFinite(minRemaining) && minRemaining > 0) {
						sleepFiber = yield* Effect.sleep(Duration.millis(minRemaining)).pipe(
							Effect.andThen(
								Effect.sync(() => {
									Queue.offerUnsafe(trigger, undefined);
								}),
							),
							Effect.forkIn(scope),
						);
					}
				});

				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const viewport =
							node.closest<HTMLElement>('[data-slot="toast-viewport"]') ?? node.parentElement;
						const abort = new AbortController();
						if (viewport !== null) {
							viewport.addEventListener(
								"pointerenter",
								() => {
									domHovering = true;
									Queue.offerUnsafe(trigger, undefined);
								},
								{ signal: abort.signal },
							);
							viewport.addEventListener(
								"pointerleave",
								() => {
									domHovering = false;
									Queue.offerUnsafe(trigger, undefined);
								},
								{ signal: abort.signal },
							);
							viewport.addEventListener(
								"focusin",
								() => {
									domFocused = true;
									Queue.offerUnsafe(trigger, undefined);
								},
								{ signal: abort.signal },
							);
							viewport.addEventListener(
								"focusout",
								(event) => {
									const related = event.relatedTarget;
									if (related instanceof Node && viewport.contains(related)) return;
									domFocused = false;
									Queue.offerUnsafe(trigger, undefined);
								},
								{ signal: abort.signal },
							);
						}
						Queue.offerUnsafe(trigger, undefined);
						return () => abort.abort();
					}),
					(cleanup) => Effect.sync(cleanup),
				);

				yield* Stream.runForEach(changes, (next) =>
					Effect.sync(() => {
						currentArgs = next;
						Queue.offerUnsafe(trigger, undefined);
					}),
				).pipe(Effect.forkScoped);

				yield* Stream.runForEach(Stream.fromQueue(trigger), () => reconcile).pipe(
					Effect.forkScoped,
				);
			}),
		),
);

const ToastTimerMessage = UiSchema.TaggedEnum({
	Expired: { id: Schema.String },
});

const ToastTimerEvents = UiSchema.TaggedEnum({
	Expired: { id: Schema.String },
});

const HudsonToastTimerDriver = Html.component({
	name: "HudsonToastTimerDriver",
	props: Schema.Struct({
		paused: Schema.Boolean,
		toasts: Schema.Array(ToastTimerItemSchema),
	}),
	model: Schema.Null,
	message: ToastTimerMessage,
	events: ToastTimerEvents,
}).make({
	init: () => null,
	update: {
		Expired: ($, { id }) =>
			$.send(KitToastProvider, { _tag: "RequestedClose", id }).emit(
				ToastTimerEvents.Expired({ id }),
			),
	},
	view: (h) =>
		h.span
			.attrs({ "data-slot": "toast-timer-driver", "aria-hidden": "true" })
			.style({ display: "none" })
			.onMount(
				HudsonToastTimerMount({
					paused: h.props.paused,
					toasts: h.props.toasts,
				}).pipe(Mount.map((id) => ToastTimerMessage.Expired({ id }))),
			),
});

interface ToasterViewProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly limit?: number | undefined;
	readonly timeout?: number | undefined;
	readonly topLayer?: boolean | undefined;
	readonly relay?: boolean | undefined;
	readonly onDismiss?: ((id: string) => Msg) | undefined;
	readonly onAction?: ((toast: ToastData) => Msg) | undefined;
	readonly children?: View.Content<Msg, R> | undefined;
}

function HudsonToaster<Msg, R = never>(h: Html.H<Msg>, props: ToasterViewProps<Msg, R> = {}) {
	const onDismiss = props.onDismiss;
	const onAction = props.onAction;
	const limit = props.limit ?? TOAST_MAX_VISIBLE;
	const defaultTimeout = props.timeout ?? TOAST_DEFAULT_TIMEOUT_MS;
	return KitToastProvider(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			limit,
			// invariant(04-hudson-ui): drive exact remainingMs countdown in HudsonToastTimerDriver rather than kit full-reset timeout
			timeout: 0,
			topLayer: props.topLayer ?? true,
			swipeDirections: ["right", "down"],
		},
		...(onDismiss !== undefined ? { onEmit: { Dismissed: ({ id }) => onDismiss(id) } } : {}),
		view: (provider) => {
			const timerItems = provider.toasts.map((toast) => ({
				id: toast.id,
				timeoutMs: toast.timeout ?? defaultTimeout,
				limited: toast.limited,
				ending: toast.transitionStatus === "ending",
				loading: toast.type === "loading",
			}));
			const visibleToasts = provider.toasts.filter((toast) => !toast.limited).slice(0, limit);
			return h.div.attr("data-slot", "toaster").children(
				props.children ?? null,
				provider
					.viewport(
						h.div.attrs({
							"data-slot": "toast-viewport",
							"aria-label": "Notifications",
						}),
					)
					.children(
						HudsonToastTimerDriver(h, {
							props: { paused: provider.expanded, toasts: timerItems },
							...(onDismiss !== undefined
								? { onEmit: { Expired: ({ id }) => onDismiss(id) } }
								: {}),
						}),
						visibleToasts.map((toast) => {
							const live = toastLiveRegionFor(
								toast.type === "error" ||
									toast.type === "warning" ||
									toast.type === "success" ||
									toast.type === "loading"
									? toast.type
									: "default",
								toast.priority === "high" ? "assertive" : "polite",
							);
							return provider
								.root({
									element: h.div.attrs({
										"data-slot": "toast",
										"data-hudson-toast": "",
										"data-hidden": toast.limited ? "true" : "false",
										role: live.role,
										"aria-live": live.ariaLive,
									}),
									toast,
								})
								.children(
									provider
										.content({ element: h.div.attr("data-slot", "toast-content"), toast })
										.children(
											toast.title !== undefined
												? provider
														.title({ element: h.strong.attr("data-slot", "toast-title"), toast })
														.children(toast.title)
												: null,
											toast.description !== undefined
												? provider
														.description({
															element: h.p.attr("data-slot", "toast-description"),
															toast,
														})
														.children(toast.description)
												: null,
										),
									onAction !== undefined
										? Button(h, {
												variant: "outline",
												size: "sm",
												onPress: onAction(toast),
												children: "Open",
											}).attr("data-toast-action", "true")
										: null,
									provider
										.close({
											element: h.button.attrs({
												"data-slot": "toast-close",
												"aria-label": "Dismiss notification",
												type: "button",
											}),
											toast,
										})
										.children(renderIcon(h, "close", { size: 14 })),
								);
						}),
					),
			);
		},
	});
}

export function HudsonToasterWithRelay<Msg, R = never>(
	h: Html.H<Msg>,
	props: Omit<ToasterViewProps<Msg, R>, "relay"> = {},
) {
	return HudsonToaster(h, {
		...props,
		children: h.div
			.attr("data-slot", "toaster-relay-host")
			.children(KitToasterRelay(h, {}), props.children ?? null),
	});
}

export { KitToaster as ToastService };
