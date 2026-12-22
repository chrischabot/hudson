import type { HostViewportFacts } from "@hudson/ui-logic";

const DEFAULT_COMPACT_VIEWPORT_WIDTH_PX = 390;
const DEFAULT_COMPACT_VIEWPORT_HEIGHT_PX = 844;
const DEFAULT_SAFE_AREA_TOP_PX = 47;
const DEFAULT_SAFE_AREA_BOTTOM_PX = 34;

export function clampNonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function parseCssPx(raw: string | undefined | null): number {
	if (raw === undefined || raw === null) return 0;
	const parsed = Number.parseFloat(raw.trim());
	return clampNonNegative(parsed);
}

function defaultMobileViewportFacts(overrides: Partial<HostViewportFacts> = {}): HostViewportFacts {
	const viewportWidthPx = overrides.viewportWidthPx ?? DEFAULT_COMPACT_VIEWPORT_WIDTH_PX;
	const viewportHeightPx = overrides.viewportHeightPx ?? DEFAULT_COMPACT_VIEWPORT_HEIGHT_PX;
	return {
		viewportWidthPx,
		viewportHeightPx,
		mainWidthPx: overrides.mainWidthPx ?? viewportWidthPx,
		coarsePointer: overrides.coarsePointer ?? true,
		safeAreaTopPx: overrides.safeAreaTopPx ?? DEFAULT_SAFE_AREA_TOP_PX,
		safeAreaBottomPx: overrides.safeAreaBottomPx ?? DEFAULT_SAFE_AREA_BOTTOM_PX,
		safeAreaLeftPx: overrides.safeAreaLeftPx ?? 0,
		safeAreaRightPx: overrides.safeAreaRightPx ?? 0,
		keyboardInsetPx: overrides.keyboardInsetPx ?? 0,
		reducedMotion: overrides.reducedMotion ?? false,
	};
}

export function readMobileViewportFacts(
	win: Window | null,
	overrides: Partial<HostViewportFacts> = {},
): HostViewportFacts {
	const defaults = defaultMobileViewportFacts(overrides);
	if (win === null) return defaults;
	const rawWidth =
		typeof win.innerWidth === "number" && Number.isFinite(win.innerWidth) && win.innerWidth > 0
			? Math.round(win.innerWidth)
			: defaults.viewportWidthPx;
	const rawHeight =
		typeof win.innerHeight === "number" && Number.isFinite(win.innerHeight) && win.innerHeight > 0
			? Math.round(win.innerHeight)
			: defaults.viewportHeightPx;
	const viewportWidthPx = overrides.viewportWidthPx ?? rawWidth;
	const viewportHeightPx = overrides.viewportHeightPx ?? rawHeight;
	const vvHeight = win.visualViewport?.height;
	const vvOffsetTop = win.visualViewport?.offsetTop ?? 0;
	const computedKeyboard =
		typeof vvHeight === "number" && Number.isFinite(vvHeight)
			? clampNonNegative(viewportHeightPx - vvHeight - vvOffsetTop)
			: defaults.keyboardInsetPx;
	const reducedMotion =
		overrides.reducedMotion ??
		(typeof win.matchMedia === "function" &&
			win.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true);

	let safeTop = defaults.safeAreaTopPx;
	let safeRight = defaults.safeAreaRightPx;
	let safeBottom = defaults.safeAreaBottomPx;
	let safeLeft = defaults.safeAreaLeftPx;
	if (typeof win.getComputedStyle === "function" && win.document?.documentElement !== undefined) {
		try {
			const style = win.getComputedStyle(win.document.documentElement);
			const readInset = (name: string, fb: number) =>
				parseCssPx(style.getPropertyValue(name)) || fb;
			if (overrides.safeAreaTopPx === undefined)
				safeTop = readInset("--hudson-safe-area-top", safeTop);
			if (overrides.safeAreaRightPx === undefined)
				safeRight = parseCssPx(style.getPropertyValue("--hudson-safe-area-right"));
			if (overrides.safeAreaBottomPx === undefined)
				safeBottom = readInset("--hudson-safe-area-bottom", safeBottom);
			if (overrides.safeAreaLeftPx === undefined)
				safeLeft = parseCssPx(style.getPropertyValue("--hudson-safe-area-left"));
		} catch {}
	}

	return {
		viewportWidthPx,
		viewportHeightPx,
		mainWidthPx: overrides.mainWidthPx ?? viewportWidthPx,
		coarsePointer: overrides.coarsePointer ?? true,
		safeAreaTopPx: safeTop,
		safeAreaRightPx: safeRight,
		safeAreaBottomPx: safeBottom,
		safeAreaLeftPx: safeLeft,
		keyboardInsetPx: overrides.keyboardInsetPx ?? computedKeyboard,
		reducedMotion,
	};
}

export function applyMobileViewportCssVars(
	doc: Document,
	container: HTMLElement,
	facts: HostViewportFacts,
): void {
	const entries: ReadonlyArray<readonly [string, string]> = [
		["--hudson-safe-area-top", `${clampNonNegative(facts.safeAreaTopPx)}px`],
		["--hudson-safe-area-right", `${clampNonNegative(facts.safeAreaRightPx)}px`],
		["--hudson-safe-area-bottom", `${clampNonNegative(facts.safeAreaBottomPx)}px`],
		["--hudson-safe-area-left", `${clampNonNegative(facts.safeAreaLeftPx)}px`],
		["--hudson-keyboard-inset", `${clampNonNegative(facts.keyboardInsetPx)}px`],
	];
	for (const [name, value] of entries) {
		doc.documentElement?.style?.setProperty(name, value);
		container.style.setProperty(name, value);
	}
	doc.documentElement?.setAttribute("data-surface", "mobile");
	container.setAttribute("data-surface", "mobile");
	container.setAttribute("data-keyboard-inset-px", String(clampNonNegative(facts.keyboardInsetPx)));
}
