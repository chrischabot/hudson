import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { Button } from "@hudson/ui";
import * as Effect from "effect/Effect";

const OUTLINE_MIN_HEADINGS = 3;
const OUTLINE_MIN_CONTAINER_WIDTH = 1_020;
const OUTLINE_MIN_WIDTH = 140;
const OUTLINE_MAX_WIDTH = 480;
const OUTLINE_MIN_DOC_WIDTH = 640;

interface OutlineHeading {
	readonly id: string;
	readonly level: 1 | 2 | 3;
	readonly text: string;
	readonly offsetTop?: number | undefined;
}

export function shouldActivateOutline(headingCount: number, containerWidth: number): boolean {
	return headingCount >= OUTLINE_MIN_HEADINGS && containerWidth >= OUTLINE_MIN_CONTAINER_WIDTH;
}

export function clampOutlineWidth(desiredWidth: number, containerWidth: number): number {
	const maxAllowed = Math.max(
		OUTLINE_MIN_WIDTH,
		Math.min(OUTLINE_MAX_WIDTH, containerWidth - OUTLINE_MIN_DOC_WIDTH),
	);
	return Math.max(OUTLINE_MIN_WIDTH, Math.min(maxAllowed, Math.round(desiredWidth)));
}

export function computeActiveHeadingId(
	headings: readonly OutlineHeading[],
	scrollTop: number,
	offsetBuffer = 24,
): string | null {
	if (headings.length === 0) return null;
	let active: OutlineHeading | undefined = headings[0];
	for (const h of headings) {
		if ((h.offsetTop ?? 0) <= scrollTop + offsetBuffer) {
			active = h;
		} else {
			break;
		}
	}
	return active?.id ?? null;
}

export function isWithinDiagonalBridge(
	prevPoint: { readonly x: number; readonly y: number },
	nextPoint: { readonly x: number; readonly y: number },
	popoverRect: {
		readonly left: number;
		readonly top: number;
		readonly right: number;
		readonly bottom: number;
	},
): boolean {
	const movingTowardsRight = nextPoint.x >= prevPoint.x && prevPoint.x <= popoverRect.right;
	const movingTowardsLeft = nextPoint.x <= prevPoint.x && prevPoint.x >= popoverRect.left;
	if (!movingTowardsRight && !movingTowardsLeft) return false;
	const minY = Math.min(prevPoint.y, popoverRect.top) - 16;
	const maxY = Math.max(prevPoint.y, popoverRect.bottom) + 16;
	return nextPoint.y >= minY && nextPoint.y <= maxY;
}

export function attachAdaptivePdfToolbar(
	toolbarEl: HTMLElement,
	options?: {
		readonly onOverflowChange?: ((collapsed: boolean) => void) | undefined;
		readonly onBlurDismiss?: (() => void) | undefined;
	},
): () => void {
	const abort = new AbortController();
	const doc = toolbarEl.ownerDocument;
	const win = doc.defaultView;

	const syncOverflow = () => {
		const actions = toolbarEl.querySelector<HTMLElement>('[data-slot="pdf-toolbar-actions"]');
		if (!actions) return;
		const collapsed = toolbarEl.clientWidth > 0 && toolbarEl.clientWidth < 460;
		toolbarEl.setAttribute("data-collapsed", collapsed ? "true" : "false");
		options?.onOverflowChange?.(collapsed);
	};

	let observer: ResizeObserver | undefined;
	if (typeof globalThis.ResizeObserver === "function") {
		observer = new globalThis.ResizeObserver(syncOverflow);
		observer.observe(toolbarEl);
	}
	syncOverflow();

	const onBlur = () => {
		const menu = toolbarEl.querySelector<HTMLElement>('[data-slot="pdf-overflow-menu"]');
		if (menu) menu.hidden = true;
		options?.onBlurDismiss?.();
	};
	win?.addEventListener("blur", onBlur, { signal: abort.signal });

	return () => {
		abort.abort();
		observer?.disconnect();
	};
}

export interface PdfToolbarProps<Msg> {
	readonly isLocal?: boolean | undefined;
	readonly overflowOpen?: boolean | undefined;
	readonly onOpenExternal?: Msg | undefined;
	readonly onSave?: Msg | undefined;
	readonly onPrint?: Msg | undefined;
	readonly onCopyPath?: Msg | undefined;
	readonly onToggleOverflow?: Msg | undefined;
}

let pdfToolbarMount: ReturnType<typeof makePdfToolbarMount> | undefined;

function makePdfToolbarMount() {
	return Mount.make("HudsonPdfToolbar", { args: {} }, (node: HTMLElement) =>
		Effect.acquireUseRelease(
			Effect.sync(() => attachAdaptivePdfToolbar(node)),
			() => Effect.never,
			(cleanup) => Effect.sync(cleanup),
		),
	);
}

export function PdfToolbar<Msg>(h: Html.H<Msg>, props: PdfToolbarProps<Msg>) {
	const act = (children: string, onPress: Msg | undefined, slot: string) =>
		onPress === undefined
			? null
			: Button(h, { variant: "ghost", size: "sm", onPress, children }).attr("data-slot", slot);
	const items = [
		props.isLocal ? act("Open in default app", props.onOpenExternal, "pdf-open-external") : null,
		act("Save", props.onSave, "pdf-save"),
		act("Print", props.onPrint, "pdf-print"),
		act("Copy path", props.onCopyPath, "pdf-copy-path"),
	];
	const toolbarMount = pdfToolbarMount ?? makePdfToolbarMount();
	pdfToolbarMount = toolbarMount;
	return h.div
		.attr("data-slot", "pdf-toolbar-actions")
		.onMount(toolbarMount({}))
		.children(
			...items,
			props.onToggleOverflow !== undefined
				? Button(h, {
						variant: "ghost",
						size: "sm",
						ariaLabel: "More PDF actions",
						onPress: props.onToggleOverflow,
						children: "•••",
					}).attr("data-slot", "pdf-overflow-trigger")
				: null,
			props.overflowOpen
				? h.div.attrs({ "data-slot": "pdf-overflow-menu", role: "menu" }).children(...items)
				: null,
		);
}
