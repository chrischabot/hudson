export const PREVIEW_SELECTION_MAX_BYTES = 262_144;
export const PREVIEW_FIND_HIGHLIGHT_CAP = 500;
const PREVIEW_FIND_MAX_MATCHES = 2_000;
const PREVIEW_FIND_BUDGET_MS = 200;
const PREVIEW_FIND_MAX_TEXT_BYTES = 2 * 1024 * 1024;
const PREVIEW_SWIPE_GAP_MS = 150;
const PREVIEW_SWIPE_TRAVEL_PX = 120;
const PREVIEW_STORAGE_CAP_BYTES = 65_536;

export type PreviewWorldEvent =
	| {
			readonly kind: "interact";
			readonly timestampMs: number;
			readonly inputType: "pointerdown" | "keydown";
	  }
	| { readonly kind: "link"; readonly href: string; readonly hashOnly: boolean }
	| { readonly kind: "selection"; readonly text: string; readonly truncated: boolean }
	| { readonly kind: "swipe"; readonly direction: "back" | "forward" }
	| { readonly kind: "escape" }
	| { readonly kind: "history"; readonly hash: string }
	| {
			readonly kind: "find_result";
			readonly query: string;
			readonly count: number;
			readonly activeIndex: number;
	  };

interface PreviewWorldFindResult {
	readonly query: string;
	readonly count: number;
	readonly paintedCount: number;
	readonly activeIndex: number;
	readonly truncatedByBudget: boolean;
}

interface PreviewWorldController {
	readonly attachToDocument: (
		doc: Document,
		win: Window,
		options?: {
			readonly stateUrl?: string | undefined;
			readonly clockNowMs?: (() => number) | undefined;
			readonly onEvent?: ((event: PreviewWorldEvent) => void) | undefined;
		},
	) => () => void;
	readonly findText: (doc: Document, query: string, activeIndex?: number) => PreviewWorldFindResult;
	readonly clearFind: (doc: Document) => void;
	readonly clearSelection: (doc: Document) => void;
}

function truncateUtf8(
	text: string,
	maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
	const enc = new TextEncoder();
	const raw = enc.encode(text);
	if (raw.byteLength <= maxBytes) return { text, truncated: false };
	const dec = new TextDecoder("utf-8", { fatal: false });
	return { text: dec.decode(raw.subarray(0, maxBytes)).replace(/\uFFFD$/u, ""), truncated: true };
}

function isLinkAllowed(href: string): boolean {
	if (href.startsWith("#")) return true;
	try {
		const url = new URL(href, "https://hudson.invalid");
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

function hasHorizontallyScrollableAncestor(target: Element | null, deltaX: number): boolean {
	let cur = target;
	while (cur) {
		const maxScroll = cur.scrollWidth - cur.clientWidth;
		if (maxScroll > 2) {
			if (deltaX < 0 && cur.scrollLeft > 0) return true;
			if (deltaX > 0 && cur.scrollLeft < maxScroll) return true;
		}
		cur = cur.parentElement;
	}
	return false;
}

export function createPreviewWorldController(): PreviewWorldController {
	const findText = (doc: Document, query: string, activeIndex = 0): PreviewWorldFindResult => {
		const cssRegistry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS
			?.highlights;
		const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown })
			.Highlight;
		const trimmed = query.trim();
		if (trimmed.length === 0 || !doc.body) {
			cssRegistry?.delete("hudson-preview-find");
			cssRegistry?.delete("hudson-preview-find-current");
			return {
				query: trimmed,
				count: 0,
				paintedCount: 0,
				activeIndex: 0,
				truncatedByBudget: false,
			};
		}

		const startedAt = performance.now();
		const needle = trimmed.toLowerCase();
		const walker = doc.createTreeWalker(doc.body, 4);
		const ranges: Range[] = [];
		let scannedBytes = 0;
		let truncatedByBudget = false;
		let current = walker.nextNode();

		while (current !== null) {
			if (
				ranges.length >= PREVIEW_FIND_MAX_MATCHES ||
				scannedBytes >= PREVIEW_FIND_MAX_TEXT_BYTES ||
				performance.now() - startedAt >= PREVIEW_FIND_BUDGET_MS
			) {
				truncatedByBudget = true;
				break;
			}
			const parentEl = current.parentElement;
			if (parentEl && !parentEl.closest("script,style,[hidden]") && current.nodeValue !== null) {
				const value = current.nodeValue;
				scannedBytes += value.length;
				const lower = value.toLowerCase();
				let offset = 0;
				while (offset < lower.length && ranges.length < PREVIEW_FIND_MAX_MATCHES) {
					const hit = lower.indexOf(needle, offset);
					if (hit === -1) break;
					const collapsedDetails = parentEl.closest("details:not([open])");
					if (collapsedDetails) collapsedDetails.setAttribute("open", "");
					const range = doc.createRange();
					range.setStart(current, hit);
					range.setEnd(current, hit + trimmed.length);
					ranges.push(range);
					offset = hit + Math.max(1, trimmed.length);
				}
			}
			current = walker.nextNode();
		}

		const clampedIdx =
			ranges.length === 0 ? 0 : Math.max(0, Math.min(ranges.length - 1, activeIndex));
		const paintedRanges = ranges.slice(0, PREVIEW_FIND_HIGHLIGHT_CAP);
		if (cssRegistry && typeof HighlightCtor === "function") {
			if (paintedRanges.length === 0) {
				cssRegistry.delete("hudson-preview-find");
				cssRegistry.delete("hudson-preview-find-current");
			} else {
				cssRegistry.set("hudson-preview-find", new HighlightCtor(...paintedRanges));
				const activeRange = ranges[clampedIdx];
				if (activeRange) {
					cssRegistry.set("hudson-preview-find-current", new HighlightCtor(activeRange));
				}
			}
		}

		return {
			query: trimmed,
			count: ranges.length,
			paintedCount: paintedRanges.length,
			activeIndex: clampedIdx,
			truncatedByBudget,
		};
	};

	const clearFind = (doc: Document): void => {
		const cssRegistry =
			(doc.defaultView as { CSS?: { highlights?: Map<string, unknown> } } | null)?.CSS
				?.highlights ??
			(globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
		cssRegistry?.delete("hudson-preview-find");
		cssRegistry?.delete("hudson-preview-find-current");
	};

	const clearSelection = (doc: Document): void => {
		doc.getSelection?.()?.removeAllRanges();
	};

	const attachToDocument: PreviewWorldController["attachToDocument"] = (doc, win, options) => {
		const nowFn = options?.clockNowMs ?? (() => performance.now());
		const emit = options?.onEvent ?? (() => {});
		const abort = new AbortController();
		const { signal } = abort;

		const emitInteract = (inputType: "pointerdown" | "keydown") => {
			emit({ kind: "interact", timestampMs: nowFn(), inputType });
		};

		doc.addEventListener(
			"pointerdown",
			(ev) => {
				if (ev.isTrusted) emitInteract("pointerdown");
			},
			{ capture: true, passive: true, signal },
		);

		doc.addEventListener(
			"keydown",
			(ev) => {
				if (ev.isTrusted && !ev.repeat) emitInteract("keydown");
				if (ev.key === "Escape" && !ev.defaultPrevented) {
					emit({ kind: "escape" });
				}
			},
			{ capture: true, signal },
		);

		doc.addEventListener(
			"click",
			(ev) => {
				if (!ev.isTrusted) return;
				const sel = doc.getSelection?.();
				if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
				const anchor =
					ev.target instanceof Element ? ev.target.closest<HTMLAnchorElement>("a[href]") : null;
				if (!anchor) return;
				const href = anchor.getAttribute("href") ?? "";
				if (!href) return;
				if (href.startsWith("#")) {
					ev.preventDefault();
					const targetEl = href.length > 1 ? doc.getElementById(href.slice(1)) : doc.body;
					targetEl?.scrollIntoView({ behavior: "smooth" });
					emit({ kind: "link", href, hashOnly: true });
					return;
				}
				if (isLinkAllowed(href)) {
					ev.preventDefault();
					emit({ kind: "link", href, hashOnly: false });
				}
			},
			{ capture: true, signal },
		);

		doc.addEventListener(
			"selectionchange",
			() => {
				const raw = doc.getSelection?.()?.toString() ?? "";
				const clipped = truncateUtf8(raw, PREVIEW_SELECTION_MAX_BYTES);
				emit({ kind: "selection", text: clipped.text, truncated: clipped.truncated });
			},
			{ passive: true, signal },
		);

		win.addEventListener(
			"hashchange",
			() => {
				emit({ kind: "history", hash: win.location?.hash ?? "" });
			},
			{ signal },
		);

		let swipeAccumX = 0;
		let swipeLastMs = 0;
		doc.addEventListener(
			"wheel",
			(ev) => {
				if (!ev.isTrusted) return;
				const target = ev.target instanceof Element ? ev.target : null;
				if (hasHorizontallyScrollableAncestor(target, ev.deltaX)) {
					swipeAccumX = 0;
					return;
				}
				if (Math.abs(ev.deltaX) <= Math.abs(ev.deltaY)) return;
				const t = nowFn();
				if (t - swipeLastMs > PREVIEW_SWIPE_GAP_MS) swipeAccumX = 0;
				swipeLastMs = t;
				swipeAccumX += ev.deltaX;
				if (swipeAccumX <= -PREVIEW_SWIPE_TRAVEL_PX) {
					swipeAccumX = 0;
					emit({ kind: "swipe", direction: "back" });
				} else if (swipeAccumX >= PREVIEW_SWIPE_TRAVEL_PX) {
					swipeAccumX = 0;
					emit({ kind: "swipe", direction: "forward" });
				}
			},
			{ capture: true, passive: true, signal },
		);

		return () => {
			abort.abort();
		};
	};

	return { attachToDocument, findText, clearFind, clearSelection };
}

export function buildIsolatedPreviewWorldSource(options: {
	readonly stateUrl: string;
	readonly storageCapBytes?: number | undefined;
}): string {
	const cap = options.storageCapBytes ?? PREVIEW_STORAGE_CAP_BYTES;
	return `(() => {
  "use strict";
  const STATE_URL = ${JSON.stringify(options.stateUrl)};
  const CAP = ${cap};
  let data = {};
  try {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", STATE_URL, false);
    xhr.send(null);
    if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) {
      const parsed = JSON.parse(xhr.responseText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
    }
  } catch {}
  let dirty = false;
  const encoder = new TextEncoder();
  const flush = (keepalive) => {
    if (!dirty) return;
    dirty = false;
    try {
      void fetch(STATE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        keepalive: Boolean(keepalive),
      });
    } catch {}
  };
  const scheduleFlush = () => {
    if (dirty) return;
    dirty = true;
    queueMicrotask(() => flush(false));
  };
  window.addEventListener("pagehide", () => flush(true));
  const checkQuota = (nextData) => {
    const bytes = encoder.encode(JSON.stringify(nextData)).byteLength;
    if (bytes > CAP) throw new DOMException("Page storage quota exceeded (64 KiB)", "QuotaExceededError");
  };
  const api = {
    get length() { return Object.keys(data).length; },
    key(i) { return Object.keys(data)[i] ?? null; },
    getItem(k) { const s = String(k).toWellFormed(); return Object.hasOwn(data, s) ? data[s] : null; },
    setItem(k, v) {
      const ks = String(k).toWellFormed();
      const vs = String(v).toWellFormed();
      const candidate = { ...data, [ks]: vs };
      checkQuota(candidate);
      data = candidate;
      scheduleFlush();
    },
    removeItem(k) {
      const ks = String(k).toWellFormed();
      if (!Object.hasOwn(data, ks)) return;
      const next = { ...data };
      delete next[ks];
      data = next;
      scheduleFlush();
    },
    clear() { data = {}; scheduleFlush(); },
  };
  const proxy = new Proxy(api, {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop);
      if (typeof prop === "string") return target.getItem(prop);
      return undefined;
    },
    set(target, prop, value) {
      if (typeof prop === "string" && !(prop in target)) {
        target.setItem(prop, String(value));
        return true;
      }
      return false;
    },
    deleteProperty(target, prop) {
      if (typeof prop === "string" && !(prop in target)) {
        target.removeItem(prop);
        return true;
      }
      return false;
    },
  });
  Object.defineProperty(window, "localStorage", { value: proxy, configurable: false });
})();`;
}
