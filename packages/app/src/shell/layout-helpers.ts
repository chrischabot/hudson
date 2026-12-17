import { SPLIT_PANEL_DEFAULTS } from "@hudson/ui";
import {
	defaultViewportFacts,
	type HostViewportFacts,
	type PanelRegion,
	type ShellLayoutSnapshot,
} from "@hudson/ui-logic";
import type * as Stream from "effect/Stream";
import type { LiveThreadProjection, LiveThreadProjectionSnapshot } from "../runtime.ts";

export function readLiveWindowViewportFacts(win: Window | null | undefined): HostViewportFacts {
	if (
		win === null ||
		win === undefined ||
		typeof win.innerWidth !== "number" ||
		!Number.isFinite(win.innerWidth) ||
		win.innerWidth <= 0
	) {
		return defaultViewportFacts();
	}
	const widthPx = Math.round(win.innerWidth);
	const heightPx =
		typeof win.innerHeight === "number" && Number.isFinite(win.innerHeight) && win.innerHeight > 0
			? Math.round(win.innerHeight)
			: 900;
	const coarsePointer =
		(typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)")?.matches) ||
		widthPx < 768;
	const reducedMotion =
		typeof win.matchMedia === "function" &&
		win.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
	return {
		viewportWidthPx: widthPx,
		viewportHeightPx: heightPx,
		mainWidthPx: widthPx,
		coarsePointer,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion,
	};
}

export function resolveDefaultWindow(rootDocument?: Document): Window | null {
	if (rootDocument?.defaultView !== null && rootDocument?.defaultView !== undefined) {
		return rootDocument.defaultView;
	}
	if (typeof globalThis.window !== "undefined") {
		return globalThis.window;
	}
	return null;
}

export function isLiveThreadProjection(
	source: LiveThreadProjection | Stream.Stream<LiveThreadProjectionSnapshot>,
): source is LiveThreadProjection {
	return (
		typeof source === "object" &&
		source !== null &&
		"changes" in source &&
		"getSnapshotSync" in source
	);
}

export function dockConfig(layout: ShellLayoutSnapshot, region: PanelRegion, available = true) {
	const config = SPLIT_PANEL_DEFAULTS[region];
	const docked =
		(region === "inspector" ? layout.inspectorPlacement : layout.bottomPlacement) === "docked";
	const touchSize = layout.facts.coarsePointer || layout.facts.viewportWidthPx <= 1024;
	return {
		...config,
		handleSizePx: available && docked ? (touchSize ? 44 : config.handleSizePx) : 0,
	};
}
