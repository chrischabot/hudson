import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import { Button } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 8;
const NATURAL_SIZE_LRU_CAP = 2_000;
const WHEEL_NOTCH_STEP = (40 * 6554) / 65_536;

const ALLOWED_EXTERNAL_RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const ALLOWED_EXTERNAL_RASTER_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

export function isAllowedExternalRasterImage(filePathOrMime: string): boolean {
	const lower = filePathOrMime.trim().toLowerCase();
	if (lower.endsWith(".svg") || lower === "image/svg+xml") return false;
	if (ALLOWED_EXTERNAL_RASTER_MIMES.has(lower)) return true;
	const dot = lower.lastIndexOf(".");
	return dot >= 0 && ALLOWED_EXTERNAL_RASTER_EXTS.has(lower.slice(dot));
}

function createNaturalSizeCache(maxEntries = NATURAL_SIZE_LRU_CAP) {
	const map = new Map<string, { readonly width: number; readonly height: number }>();
	return {
		get: (key: string) => {
			const hit = map.get(key);
			if (!hit) return undefined;
			map.delete(key);
			map.set(key, hit);
			return hit;
		},
		set: (key: string, width: number, height: number) => {
			if (width <= 0 || height <= 0) return;
			map.delete(key);
			map.set(key, { width, height });
			while (map.size > maxEntries) {
				const oldest = map.keys().next();
				if (oldest.done) break;
				map.delete(oldest.value);
			}
		},
		size: () => map.size,
	};
}

export const sharedNaturalSizeCache = createNaturalSizeCache();

function isNotchedMouseWheel(event: {
	readonly deltaY: number;
	readonly deltaX?: number | undefined;
	readonly deltaMode?: number | undefined;
	readonly ctrlKey?: boolean | undefined;
}): boolean {
	if (event.ctrlKey) return true;
	if ((event.deltaMode ?? 0) !== 0) return true;
	const absY = Math.abs(event.deltaY);
	if (absY < 20 || Math.abs(event.deltaX ?? 0) > 1) return false;
	const normalized = absY / WHEEL_NOTCH_STEP;
	return Math.abs(normalized - Math.round(normalized)) < 0.15 || absY % 40 === 0;
}

interface ZoomPanState {
	readonly scale: number;
	readonly tx: number;
	readonly ty: number;
	readonly baseWidth: number;
	readonly baseHeight: number;
}

interface ZoomPanController {
	readonly attachTarget: (el: HTMLElement | null) => void;
	readonly setBaseSize: (width: number, height: number) => void;
	readonly setZoom: (nextScale: number, anchorX?: number, anchorY?: number) => void;
	readonly panBy: (dx: number, dy: number) => void;
	readonly resetFit: () => void;
	readonly toggleDoubleClickZoom: () => void;
	readonly handleWheel: (event: {
		readonly deltaX: number;
		readonly deltaY: number;
		readonly deltaMode?: number | undefined;
		readonly ctrlKey?: boolean | undefined;
		readonly clientX?: number | undefined;
		readonly clientY?: number | undefined;
		readonly preventDefault?: (() => void) | undefined;
	}) => "zoom" | "pan";
	readonly handleKeyDown: (
		key: string,
		mods?: { readonly metaKey?: boolean | undefined; readonly ctrlKey?: boolean | undefined },
	) => "zoom_in" | "zoom_out" | "fit" | "actual" | "prev" | "next" | "copy" | "close" | null;
	readonly getState: () => ZoomPanState;
	readonly flushNow: () => void;
	readonly dispose: () => void;
}

export function createZoomPanController(options?: {
	readonly baseWidth?: number | undefined;
	readonly baseHeight?: number | undefined;
	readonly onNavigateGallery?: ((dir: -1 | 1) => void) | undefined;
	readonly onCopy?: (() => void) | undefined;
	readonly onClose?: (() => void) | undefined;
}): ZoomPanController {
	let targetEl: HTMLElement | null = null;
	let scale = 1;
	let tx = 0;
	let ty = 0;
	let baseWidth = Math.max(1, options?.baseWidth ?? 800);
	let baseHeight = Math.max(1, options?.baseHeight ?? 600);
	let rafId: number | null = null;
	let disposed = false;

	const applyStyles = () => {
		rafId = null;
		if (disposed || !targetEl) return;
		// invariant(W3-M1/ZoomLightbox): update layout width/height so SVGs and Mermaid diagrams rasterize vector-sharp at any magnification.
		targetEl.style.width = `${Math.round(baseWidth * scale)}px`;
		targetEl.style.height = `${Math.round(baseHeight * scale)}px`;
		targetEl.style.transform = `translate(${Math.round(tx)}px, ${Math.round(ty)}px)`;
		targetEl.setAttribute("data-zoom-scale", scale.toFixed(2));
	};

	const scheduleFlush = () => {
		if (disposed) return;
		if (typeof globalThis.requestAnimationFrame === "function") {
			if (rafId !== null) return;
			rafId = globalThis.requestAnimationFrame(applyStyles);
		} else {
			applyStyles();
		}
	};

	const setZoom = (nextScale: number, anchorX = 0, anchorY = 0) => {
		const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(nextScale.toFixed(4))));
		if (clamped === scale) return;
		const ratio = clamped / scale;
		tx = anchorX - (anchorX - tx) * ratio;
		ty = anchorY - (anchorY - ty) * ratio;
		scale = clamped;
		scheduleFlush();
	};

	const panBy = (dx: number, dy: number) => {
		tx += dx;
		ty += dy;
		scheduleFlush();
	};

	const resetFit = () => {
		scale = 1;
		tx = 0;
		ty = 0;
		scheduleFlush();
	};

	const toggleDoubleClickZoom = () => {
		if (Math.abs(scale - 1) < 0.05) setZoom(2);
		else resetFit();
	};

	const handleWheel: ZoomPanController["handleWheel"] = (event) => {
		event.preventDefault?.();
		if (isNotchedMouseWheel(event)) {
			const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
			setZoom(scale * factor, event.clientX ?? 0, event.clientY ?? 0);
			return "zoom";
		}
		panBy(-event.deltaX, -event.deltaY);
		return "pan";
	};

	const handleKeyDown: ZoomPanController["handleKeyDown"] = (key, mods) => {
		const mod = Boolean(mods?.metaKey || mods?.ctrlKey);
		if (mod && key.toLowerCase() === "c") {
			options?.onCopy?.();
			return "copy";
		}
		if (key === "+" || key === "=") {
			setZoom(scale * 1.25);
			return "zoom_in";
		}
		if (key === "-" || key === "_") {
			setZoom(scale / 1.25);
			return "zoom_out";
		}
		if (key === "0") {
			resetFit();
			return "fit";
		}
		if (key === "1") {
			setZoom(1);
			tx = 0;
			ty = 0;
			scheduleFlush();
			return "actual";
		}
		if (key === "ArrowLeft") {
			options?.onNavigateGallery?.(-1);
			return "prev";
		}
		if (key === "ArrowRight") {
			options?.onNavigateGallery?.(1);
			return "next";
		}
		if (key === "Escape") {
			options?.onClose?.();
			return "close";
		}
		return null;
	};

	return {
		attachTarget: (el) => {
			targetEl = el;
			if (el) applyStyles();
		},
		setBaseSize: (width, height) => {
			baseWidth = Math.max(1, width);
			baseHeight = Math.max(1, height);
			scheduleFlush();
		},
		setZoom,
		panBy,
		resetFit,
		toggleDoubleClickZoom,
		handleWheel,
		handleKeyDown,
		getState: () => ({ scale, tx, ty, baseWidth, baseHeight }),
		flushNow: applyStyles,
		dispose: () => {
			disposed = true;
			if (rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
				globalThis.cancelAnimationFrame(rafId);
				rafId = null;
			}
			targetEl = null;
		},
	};
}

export interface ZoomLightboxProps<Msg> {
	readonly open: boolean;
	readonly src: string;
	readonly alt: string;
	readonly externalFile?: boolean | undefined;
	readonly bounded?: boolean | undefined;
	readonly galleryCount?: number | undefined;
	readonly galleryIndex?: number | undefined;
	readonly onNavigateGallery?: ((dir: -1 | 1) => Msg) | undefined;
	readonly onClose?: Msg | undefined;
}

let zoomLightboxMount: ReturnType<typeof makeZoomLightboxMount> | undefined;

function makeZoomLightboxMount() {
	return Mount.make(
		"HudsonZoomLightbox",
		{ args: { open: Schema.Boolean } },
		(node: HTMLElement, args) =>
			Effect.acquireUseRelease(
				Effect.sync(() => {
					if (!args.open) return () => {};
					const ctrl = createZoomPanController();
					const stage = node.querySelector<HTMLElement>('[data-slot="zoom-lightbox-stage"]');
					ctrl.attachTarget(stage);
					const a = new AbortController();
					const opt = { signal: a.signal };
					node.addEventListener("wheel", (e) => ctrl.handleWheel(e), {
						passive: false,
						signal: a.signal,
					});
					node.addEventListener("dblclick", () => ctrl.toggleDoubleClickZoom(), opt);
					node.ownerDocument.addEventListener(
						"keydown",
						(e) => {
							ctrl.handleKeyDown(e.key, { metaKey: e.metaKey, ctrlKey: e.ctrlKey });
						},
						opt,
					);
					return () => {
						a.abort();
						ctrl.dispose();
					};
				}),
				() => Effect.never,
				(cleanup) => Effect.sync(cleanup),
			),
	);
}

export function ZoomLightbox<Msg>(h: Html.H<Msg>, props: ZoomLightboxProps<Msg>): View.Input<Msg> {
	if (!props.open) return null;
	if (props.externalFile && !isAllowedExternalRasterImage(props.src)) return null;
	const count = props.galleryCount ?? 1;
	const idx = props.galleryIndex ?? 0;
	const mount = zoomLightboxMount ?? makeZoomLightboxMount();
	zoomLightboxMount = mount;
	return h.dialog
		.attrs({
			open: "",
			"data-slot": "zoom-lightbox",
			"aria-label": props.alt || "Image preview",
			...(props.bounded ? { "data-bounded": "true" } : {}),
			...(count > 1 ? { "data-image-gallery": `${idx + 1}/${count}` } : {}),
		})
		.onMount(mount({ open: props.open }))
		.children(
			h.div.attr("data-slot", "zoom-lightbox-toolbar").children(
				...(count > 1 && props.onNavigateGallery
					? [
							Button(h, {
								variant: "ghost",
								size: "sm",
								ariaLabel: "Previous image",
								onPress: props.onNavigateGallery(-1),
								children: "Prev",
							}),
							Button(h, {
								variant: "ghost",
								size: "sm",
								ariaLabel: "Next image",
								onPress: props.onNavigateGallery(1),
								children: "Next",
							}),
						]
					: []),
				props.onClose !== undefined
					? Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "close",
							ariaLabel: "Close preview",
							onPress: props.onClose,
						})
					: null,
			),
			h.div
				.attr("data-slot", "zoom-lightbox-stage")
				.children(h.img.attrs({ src: props.src, alt: props.alt })),
		);
}
