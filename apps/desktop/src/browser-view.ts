import { makePlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";

const BROWSER_LOAD_SNAPSHOT_DELAY_MS = 500;
const BROWSER_RESIZE_SNAPSHOT_DELAY_MS = 400;

interface BrowserFrameBox {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

export interface BrowserNativeViewDriver {
	readonly show: (tabId: string, bounds: BrowserFrameBox, zoomFactor: number) => Promise<void>;
	readonly hide: (tabId: string) => Promise<void>;
	readonly navigate: (tabId: string, url: string) => Promise<void>;
	readonly step: (tabId: string, direction: "back" | "forward" | "reload") => Promise<void>;
	readonly snapshot: (tabId: string) => Promise<string | null>;
	readonly attachArtifact?: (
		id: string,
		input: {
			readonly targetUrl: string;
			readonly stateUrl: string;
			readonly worldScript: string;
		},
	) => Promise<void>;
}

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:[/:?#].*)?$/iu;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/iu;
const DISALLOWED_SCHEMES = /^(?:javascript|data|vbscript|file):/iu;

export function normalizeBrowserUrl(rawInput: string): string {
	const trimmed = rawInput.trim();
	if (trimmed.length === 0) return "about:blank";
	if (DISALLOWED_SCHEMES.test(trimmed)) {
		return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
	}
	if (/^https?:\/\//iu.test(trimmed)) {
		try {
			const parsed = new URL(trimmed);
			if (parsed.username || parsed.password) {
				parsed.username = "";
				parsed.password = "";
			}
			return parsed.toString();
		} catch {
			return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
		}
	}
	if (LOCAL_HOST_RE.test(trimmed)) return `http://${trimmed}`;
	if (DOMAIN_RE.test(trimmed) && !/\s/u.test(trimmed)) return `https://${trimmed}`;
	return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

export function rectsIntersect(a: BrowserFrameBox, b: BrowserFrameBox): boolean {
	if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
	return !(
		a.left + a.width <= b.left ||
		b.left + b.width <= a.left ||
		a.top + a.height <= b.top ||
		b.top + b.height <= a.top
	);
}

const OVERLAY_SELECTOR =
	'dialog[open], [role="dialog"], [role="menu"], [popover]:popover-open, [data-slot="command-palette"], [data-slot="overlay-panel"]';

function recordAffectsOverlayCover(mutation: {
	readonly type: string;
	readonly target?: unknown;
	readonly attributeName?: string | null;
}): boolean {
	if (mutation.type === "childList") return true;
	if (mutation.type === "attributes") {
		return (
			mutation.attributeName === "open" ||
			mutation.attributeName === "hidden" ||
			mutation.attributeName === "aria-hidden" ||
			mutation.attributeName === "data-state"
		);
	}
	return false;
}

export function isBrowserFrameCovered(
	frameEl: HTMLElement,
	doc: Document = frameEl.ownerDocument,
): boolean {
	const box = frameEl.getBoundingClientRect();
	const frameBox: BrowserFrameBox = {
		left: box.left,
		top: box.top,
		width: box.width,
		height: box.height,
	};
	const overlays = doc.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR);
	for (const el of overlays) {
		if (el === frameEl || el.contains(frameEl)) continue;
		if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") continue;
		const rect = el.getBoundingClientRect();
		if (rectsIntersect(frameBox, rect)) return true;
	}
	return false;
}

interface BrowserOverlayController {
	readonly setTab: (tabId: string, uiZoomPercent?: number) => Promise<void>;
	readonly navigate: (rawInput: string) => Promise<string>;
	readonly step: (direction: "back" | "forward" | "reload") => Promise<void>;
	readonly captureSnapshot: () => Promise<string | null>;
	readonly syncVisibility: () => Promise<boolean>;
	readonly attach: (frameEl: HTMLElement, doc?: Document) => () => void;
	readonly currentState: () => {
		readonly tabId: string;
		readonly turn: number;
		readonly visible: boolean;
		readonly covered: boolean;
		readonly snapshotUrl: string | null;
	};
}

export function createBrowserOverlayController(
	driver: BrowserNativeViewDriver,
	initialTabId = "browser-1",
): BrowserOverlayController {
	let tabId = initialTabId;
	let uiZoom = 100;
	let turn = 0;
	let visible = false;
	let covered = false;
	let snapshotUrl: string | null = null;
	let frameEl: HTMLElement | null = null;

	const currentBounds = (): BrowserFrameBox => {
		if (!frameEl) return { left: 0, top: 0, width: 0, height: 0 };
		const rect = frameEl.getBoundingClientRect();
		return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
	};

	const applySnapshotToFrame = (url: string | null) => {
		snapshotUrl = url;
		if (!frameEl) return;
		frameEl.style.backgroundImage = url ? `url(${JSON.stringify(url)})` : "";
		frameEl.style.backgroundSize = "100% 100%";
		frameEl.style.backgroundRepeat = "no-repeat";
	};

	const captureSnapshot = async (): Promise<string | null> => {
		const capturedTurn = turn;
		const capturedTab = tabId;
		const dataUrl = await driver.snapshot(capturedTab);
		if (capturedTurn !== turn || capturedTab !== tabId) return null;
		if (dataUrl) applySnapshotToFrame(dataUrl);
		return dataUrl;
	};

	const syncVisibility = async (): Promise<boolean> => {
		const capturedTurn = turn;
		const capturedTab = tabId;
		covered = frameEl ? isBrowserFrameCovered(frameEl) : false;
		if (covered) {
			if (visible) {
				await driver.hide(capturedTab);
				if (capturedTurn === turn) visible = false;
			}
			return false;
		}
		if (!visible && frameEl) {
			await driver.show(capturedTab, currentBounds(), uiZoom / 100);
			if (capturedTurn === turn) visible = true;
		}
		return visible;
	};

	const setTab = async (nextTabId: string, nextZoomPercent = uiZoom): Promise<void> => {
		const prevTab = tabId;
		turn += 1;
		tabId = nextTabId;
		uiZoom = nextZoomPercent;
		if (prevTab !== nextTabId && visible) {
			await driver.hide(prevTab);
			visible = false;
		}
		await syncVisibility();
	};

	const navigate = async (rawInput: string): Promise<string> => {
		const capturedTurn = ++turn;
		const url = normalizeBrowserUrl(rawInput);
		await driver.navigate(tabId, url);
		if (capturedTurn === turn) {
			await Effect.runPromise(Effect.sleep(`${BROWSER_LOAD_SNAPSHOT_DELAY_MS} millis`));
			if (capturedTurn === turn) await captureSnapshot();
		}
		return url;
	};

	const step = async (direction: "back" | "forward" | "reload"): Promise<void> => {
		const capturedTurn = ++turn;
		await driver.step(tabId, direction);
		if (capturedTurn === turn) await captureSnapshot();
	};

	const attach = (el: HTMLElement, doc: Document = el.ownerDocument): (() => void) => {
		frameEl = el;
		const win = doc.defaultView;
		const onPointerLeave = () => {
			void captureSnapshot();
		};
		const onFocus = () => {
			void captureSnapshot();
			void syncVisibility();
		};
		const onToggle = () => {
			void syncVisibility();
		};
		el.addEventListener("pointerleave", onPointerLeave);
		win?.addEventListener("focus", onFocus);
		doc.addEventListener("toggle", onToggle, { capture: true });

		const mutObserver =
			typeof MutationObserver === "function"
				? new MutationObserver((records) => {
						if (records.some(recordAffectsOverlayCover)) {
							void syncVisibility();
						}
					})
				: null;
		mutObserver?.observe(doc.body ?? doc.documentElement, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["open", "hidden", "aria-hidden", "data-state"],
		});

		let resizeGen = 0;
		const resizeObserver =
			typeof ResizeObserver === "function"
				? new ResizeObserver(() => {
						const gen = ++resizeGen;
						void syncVisibility();
						void Effect.runPromise(Effect.sleep(`${BROWSER_RESIZE_SNAPSHOT_DELAY_MS} millis`)).then(
							() => {
								if (gen === resizeGen) return captureSnapshot();
								return null;
							},
						);
					})
				: null;
		resizeObserver?.observe(el);

		void syncVisibility();

		return () => {
			el.removeEventListener("pointerleave", onPointerLeave);
			win?.removeEventListener("focus", onFocus);
			doc.removeEventListener("toggle", onToggle, { capture: true });
			mutObserver?.disconnect();
			resizeObserver?.disconnect();
			if (frameEl === el) frameEl = null;
		};
	};

	return {
		setTab,
		navigate,
		step,
		captureSnapshot,
		syncVisibility,
		attach,
		currentState: () => ({ tabId, turn, visible, covered, snapshotUrl }),
	};
}

export interface AttachedArtifactWorldPayload {
	readonly id: string;
	readonly targetUrl: string;
	readonly stateUrl: string;
	readonly worldScript: string;
}

export function bindDesktopPreviewIpcHandlers(options: {
	readonly browserDriver?: BrowserNativeViewDriver | undefined;
	readonly buildWorldSource?: ((opts: { readonly stateUrl: string }) => string) | undefined;
	readonly onAttachArtifact?:
		| ((artifact: AttachedArtifactWorldPayload) => Promise<void> | void)
		| undefined;
	readonly onDisposeSession?: ((id: string) => Effect.Effect<unknown>) | undefined;
}) {
	const wrap =
		(
			channel:
				| "hudson:preview:attach"
				| "hudson:preview:bounds"
				| "hudson:preview:visible"
				| "hudson:preview:dispose",
			fn: (payload: unknown) => Promise<void>,
		) =>
		(payload: unknown) =>
			Effect.tryPromise({
				try: () => fn(payload).then(() => undefined),
				catch: (e) => makePlatformError("bridge_failed", String(e), { channel }),
			});
	return {
		"hudson:preview:attach": wrap("hudson:preview:attach", async (payload) => {
			const { id, target } = payload as {
				readonly id: string;
				readonly target: string | Record<string, unknown>;
			};
			if (typeof target === "string") {
				if (target.startsWith("hudson-artifact://") && URL.canParse(target)) {
					const parsed = new URL(target);
					const stateUrl = `${parsed.origin}/__hudson_state__`;
					const worldScript = options.buildWorldSource?.({ stateUrl }) ?? "";
					const artifactPayload: AttachedArtifactWorldPayload = {
						id,
						targetUrl: target,
						stateUrl,
						worldScript,
					};
					await options.browserDriver?.attachArtifact?.(id, artifactPayload);
					await options.onAttachArtifact?.(artifactPayload);
					return;
				}
				if (options.browserDriver) {
					await options.browserDriver.navigate(id, normalizeBrowserUrl(target));
				}
				return;
			}
			if (typeof target === "object" && target !== null && typeof target.stateUrl === "string") {
				const targetUrl =
					typeof target.url === "string"
						? target.url
						: typeof target.entryUrl === "string"
							? target.entryUrl
							: target.stateUrl;
				const worldScript = options.buildWorldSource?.({ stateUrl: target.stateUrl }) ?? "";
				const artifactPayload: AttachedArtifactWorldPayload = {
					id,
					targetUrl,
					stateUrl: target.stateUrl,
					worldScript,
				};
				await options.browserDriver?.attachArtifact?.(id, artifactPayload);
				await options.onAttachArtifact?.(artifactPayload);
			}
		}),
		"hudson:preview:bounds": wrap("hudson:preview:bounds", async (payload) => {
			const { id, bounds } = payload as {
				readonly id: string;
				readonly bounds: {
					readonly x: number;
					readonly y: number;
					readonly width: number;
					readonly height: number;
				};
			};
			await options.browserDriver?.show(
				id,
				{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height },
				1,
			);
		}),
		"hudson:preview:visible": wrap("hudson:preview:visible", async (payload) => {
			const { id, visible } = payload as { readonly id: string; readonly visible: boolean };
			if (!visible) await options.browserDriver?.hide(id);
		}),
		"hudson:preview:dispose": (payload: unknown) =>
			Effect.gen(function* () {
				const id = typeof payload === "string" ? payload : (payload as { readonly id: string }).id;
				if (options.onDisposeSession) yield* options.onDisposeSession(id);
				const driver = options.browserDriver;
				if (driver) {
					yield* Effect.tryPromise({
						try: () => driver.hide(id),
						catch: (e) =>
							makePlatformError("bridge_failed", String(e), { channel: "hudson:preview:dispose" }),
					});
				}
				return undefined;
			}),
	} as const;
}
