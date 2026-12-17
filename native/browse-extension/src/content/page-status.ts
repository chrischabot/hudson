// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/content/page-status.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { pageStatusFromJson, type PageStatus } from "../agent-relay/protocol";

type Loaded = { __opencodeBrowserPageStatus?: true };

let current: PageStatus | undefined;
let completing: string | undefined;
let host: HTMLElement | undefined;
let root: ShadowRoot | undefined;
let edge: HTMLElement | undefined;
let observer: MutationObserver | undefined;

if (!(globalThis as Loaded).__opencodeBrowserPageStatus) {
	(globalThis as Loaded).__opencodeBrowserPageStatus = true;
	chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
		if (typeof message !== "object" || message === null || !("action" in message)) return;
		if (message.action === "evict-extension-frames") {
			sendResponse({ removed: evictForeignFrames(document) });
			return;
		}
		if (message.action === "page-status.clear") return clear();
		const status = "status" in message ? pageStatusFromJson(message.status) : undefined;
		if (message.action !== "page-status.set" || !status) return;
		current = status;
		completing = undefined;
		if (status.state === "running") evictForeignFrames(document);
		render();
	});
	void chrome.runtime.sendMessage({ action: "page-status.ready" }).catch(() => undefined);
}

function waiting() {
	return current?.state === "waiting" && current.handoffId !== undefined && !current.recording;
}

function render() {
	if (!current) return;
	const showing = waiting();
	if (!showing) removeHost();
	else if (document.documentElement) {
		const shadow = root ?? create();
		const pill = shadow.getElementById("pill")!;
		pill.dataset.state = "waiting";
		shadow.getElementById("label")!.textContent = "Waiting for you";
		pill.title = [
			current.owner === "session" ? "An agent opened this tab" : "You let agents use this tab",
			current.sessionId ? `Session ${current.sessionId}` : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		shadow.getElementById("message")!.textContent =
			current.message ?? "Finish this step, then continue.";
		shadow.getElementById("origin")!.textContent = pageOrigin();
		const button = shadow.getElementById("continue") as HTMLButtonElement;
		button.disabled = completing === current.handoffId;
		button.textContent = completing === current.handoffId ? "Continuing…" : "Continue";
		raise();
	}
	if ((current.state === "running" || showing) && document.documentElement) {
		observer ??= new MutationObserver((records) => {
			if (!current) return;
			if (current.state === "running")
				for (const record of records)
					for (const node of record.addedNodes) evictForeignFrames(node);
			if (!waiting()) return;
			if (
				records.some(
					(record) =>
						record.attributeName === "open" &&
						record.target !== host &&
						opened(record.target) &&
						covers(record.target),
				)
			)
				retop();
			else if (
				records.some(
					(record) =>
						record.target === host ||
						record.target === edge ||
						!host?.isConnected ||
						!edge?.isConnected,
				)
			)
				raise();
		});
		observer.observe(document.documentElement, {
			childList: true,
			subtree: true,
			attributeFilter: ["open"],
		});
		if (host) observer.observe(host, { attributes: true });
		if (edge) observer.observe(edge, { attributes: true });
	} else {
		observer?.disconnect();
		observer = undefined;
	}
	watchTopLayer(showing);
}

function opened(node: Node) {
	return node instanceof HTMLDialogElement && node.open;
}

function covers(element: Node) {
	if (!(element instanceof Element)) return true;
	try {
		if (element.matches(":modal")) return true;
	} catch {}
	const box = element.getBoundingClientRect();
	return [root?.getElementById("card"), root?.getElementById("pill")].some((part) => {
		if (!part) return false;
		const own = part.getBoundingClientRect();
		return (
			box.left < own.right && own.left < box.right && box.top < own.bottom && own.top < box.bottom
		);
	});
}

let watching = false;
function watchTopLayer(on: boolean) {
	if (on === watching) return;
	watching = on;
	const method = on ? "addEventListener" : "removeEventListener";
	document[method]("toggle", onTopLayer, true);
	document[method]("fullscreenchange", onTopLayer, true);
}

function onTopLayer(event: Event) {
	if (!waiting() || event.target === host) return;
	if (
		event.type === "toggle" &&
		((event as ToggleEvent).newState !== "open" || !covers(event.target as Node))
	)
		return;
	if (event.type === "fullscreenchange" && !document.fullscreenElement) return;
	retop();
}

const RETOPS_PER_SECOND = 10;
let retops = { second: 0, count: 0 };

function retop() {
	if (!host?.isConnected) return raise();
	const second = Math.floor(performance.now() / 1000);
	if (retops.second !== second) retops = { second, count: 0 };
	if (++retops.count > RETOPS_PER_SECOND) return;
	try {
		if (host.matches(":popover-open")) host.hidePopover();
	} catch {}
	raise();
}

function pageOrigin() {
	const origin = location.origin;
	return origin && origin !== "null"
		? origin
		: location.protocol === "file:"
			? location.href
			: "This page";
}

function raise() {
	if (!host || !document.documentElement) return;
	for (const name of host.getAttributeNames()) if (name !== "popover") host.removeAttribute(name);
	if (host.getAttribute("popover") !== "manual") host.setAttribute("popover", "manual");
	if (!host.isConnected) document.documentElement.append(host);
	if (edge) {
		for (const name of edge.getAttributeNames()) edge.removeAttribute(name);
		if (!edge.isConnected) document.documentElement.append(edge);
	}
	try {
		if (!host.matches(":popover-open")) host.showPopover();
	} catch {}
}

function evictForeignFrames(root: Node): number {
	const own = `chrome-extension://${chrome.runtime.id}`;
	const foreign = (element: Element) => {
		const tag = element.tagName.toLowerCase();
		if (
			tag.startsWith("com-1password-") ||
			element.hasAttribute("data-onepassword-extension") ||
			element.hasAttribute("data-lastpass-root") ||
			element.id.startsWith("bitwarden-")
		)
			return true;
		if (tag !== "iframe" && tag !== "frame" && tag !== "object" && tag !== "embed") return false;
		const src = element.getAttribute("src") ?? element.getAttribute("data") ?? "";
		return src.startsWith("chrome-extension://") && !src.startsWith(own);
	};
	let removed = 0;
	const visit = (node: Element | Document | ShadowRoot) => {
		if (node instanceof Element && foreign(node)) {
			node.remove();
			removed++;
			return;
		}
		if (node instanceof Element && node.shadowRoot) visit(node.shadowRoot);
		for (const element of Array.from(node.querySelectorAll("*"))) {
			if (!node.contains(element)) continue;
			if (foreign(element)) {
				element.remove();
				removed++;
				continue;
			}
			if (element.shadowRoot) visit(element.shadowRoot);
		}
	};
	if (root instanceof Element || root instanceof Document || root instanceof ShadowRoot)
		visit(root);
	return removed;
}

function create() {
	edge = document.createElement("div");
	edge.attachShadow({
		mode: "closed",
	}).innerHTML = `<style>${EDGE_STYLE}</style><div id="vignette"></div>`;
	host = document.createElement("div");
	host.setAttribute("popover", "manual");
	root = host.attachShadow({ mode: "closed" });
	root.innerHTML = `<style>${STYLE}</style>
    <div id="card" role="dialog" aria-labelledby="title" aria-describedby="message">
      <div id="head"><span id="dot"></span><span id="title">Your turn</span><span id="source">${MARK}Hudson</span></div>
      <p id="origin"></p>
      <p id="message"></p>
      <div id="actions"><button id="continue" type="button">Continue</button></div>
    </div>
    <div id="pill" role="status" aria-live="polite">${MARK}<span id="label"></span><span id="light"></span></div>`;
	root.getElementById("continue")!.addEventListener("click", (event) => {
		if (!event.isTrusted) return;
		const handoffId = current?.handoffId;
		if (!handoffId || completing === handoffId) return;
		completing = handoffId;
		render();
		void chrome.runtime.sendMessage({ action: "handoff.complete", handoffId }).catch(() => {
			completing = undefined;
			render();
		});
	});
	host.addEventListener("toggle", () => {
		if (waiting()) queueMicrotask(raise);
	});
	return root;
}

function removeHost() {
	host?.remove();
	edge?.remove();
	edge = undefined;
	host = undefined;
	root = undefined;
}

function clear() {
	current = undefined;
	completing = undefined;
	observer?.disconnect();
	observer = undefined;
	watchTopLayer(false);
	removeHost();
}

const MARK = `<svg class="mark" viewBox="6 4 20 24" width="10" height="12" fill="none" aria-hidden="true"><path d="M14.2 5.2a2.4 2.4 0 0 1 4.4 1.3c-.2 1.3-2.6 1.4-2.6 2.7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M8.3 22.2c2.1-2.1 2.4-4.5 2.4-7.4a5.3 5.3 0 0 1 10.6 0c0 2.9.3 5.3 2.4 7.4l.9.9H7.4z" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><circle cx="16" cy="25.9" r="2" fill="currentColor"/></svg>`;

const STYLE = `
  :host { all: initial !important; display: flex !important; flex-direction: column !important;
    align-items: flex-end !important; gap: 10px !important; position: fixed !important; inset: auto 0 0 auto !important;
    width: max-content !important; height: auto !important; max-width: 100vw !important; margin: 0 !important;
    padding: 0 12px 12px !important; border: 0 !important; box-sizing: border-box !important;
    background: transparent !important; overflow: visible !important; z-index: 2147483647 !important;
    pointer-events: none !important; }
  * { box-sizing: border-box; }
  #pill, #card { --bg: #22201c; --fg: #faf7f2; --muted: #b3aa98; --faint: #857c6b; --ring: rgba(217,167,74,.22);
    --running: #5da982; --waiting: #d9a74a; --idle: #7f7767; --button: #d9a74a; --button-fg: #141311; --button-hover: #e6b960;
    font-family: "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; font-style: normal;
    font-synthesis: none; text-transform: none; text-align: left; -webkit-font-smoothing: antialiased; color: var(--fg); }
  #pill { position: relative; display: inline-flex; align-items: center; gap: 7px; height: 26px;
    padding: 0 10px 0 9px; border-radius: 999px; background: color-mix(in srgb, var(--bg) 92%, transparent);
    box-shadow: 0 0 0 1px var(--ring), 0 6px 16px rgba(0,0,0,.22); backdrop-filter: blur(10px);
    font-size: 12px; font-weight: 500; line-height: 26px; letter-spacing: -.01em; white-space: nowrap; }
  .mark { flex: none; display: block; }
  #pill .mark { color: var(--fg); }
  #label { display: block; }
  #light { flex: none; width: 6px; height: 6px; border-radius: 999px; background: var(--idle); }
  #pill[data-state="waiting"] #light { background: var(--waiting); box-shadow: 0 0 0 3px color-mix(in srgb, var(--waiting) 24%, transparent); }
  #card { position: relative; width: 320px; max-width: calc(100vw - 24px); padding: 12px 12px 12px 14px;
    border-radius: 12px; border-top: 2px solid var(--waiting); background: var(--bg); pointer-events: auto; user-select: text;
    box-shadow: 0 0 0 1px var(--ring), 0 18px 44px rgba(0,0,0,.34); animation: enter .22s cubic-bezier(.2,.8,.2,1) both; }
  #head { display: flex; align-items: center; gap: 8px; height: 20px; }
  #dot { flex: none; width: 7px; height: 7px; border-radius: 999px; background: var(--waiting);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--waiting) 24%, transparent); }
  #title { font-family: "PT Serif", Georgia, "Times New Roman", serif; font-size: 15px; font-weight: 400; line-height: 20px; letter-spacing: -.015em; }
  #source { margin-left: auto; display: inline-flex; align-items: center; gap: 5px; color: var(--faint); font-size: 11.5px;
    font-weight: 500; line-height: 20px; }
  #source .mark { width: 7px; height: 9px; }
  #origin { margin: 6px 0 0; color: var(--fg); font-size: 12px; font-weight: 500; line-height: 17px; overflow-wrap: anywhere; }
  #message { margin: 6px 0 12px; color: var(--muted); font-size: 13px; line-height: 19px; overflow-wrap: anywhere; }
  #actions { display: flex; justify-content: flex-end; }
  #continue { all: unset; box-sizing: border-box; cursor: pointer; height: 28px; padding: 0 12px; border-radius: 7px;
    background: var(--button); color: var(--button-fg); font-family: inherit; font-size: 13px; font-weight: 500; line-height: 28px;
    transition: background-color .12s; }
  @media (hover: hover) and (pointer: fine) { #continue:hover { background: var(--button-hover); } }
  #continue:focus-visible { outline: 2px solid var(--waiting); outline-offset: 2px; }
  #continue:disabled { cursor: default; opacity: .6; }
  @media (prefers-color-scheme: light) {
    #pill, #card { --bg: #fdfbf7; --fg: #141311; --muted: #5b554a; --faint: #857c6b; --ring: rgba(138,94,20,.22);
      --running: #24573e; --waiting: #8a5e14; --idle: #aaa190; --button: #141311; --button-fg: #faf7f2; --button-hover: #000; }
    #pill { box-shadow: 0 0 0 1px var(--ring), 0 6px 16px rgba(0,0,0,.10); }
    #card { box-shadow: 0 0 0 1px var(--ring), 0 18px 44px rgba(0,0,0,.14); }
  }
  @keyframes enter { from { opacity: 0; transform: translateY(6px) scale(.98); } }
  @media (prefers-reduced-motion: reduce) { #light, #card { animation: none !important; } }
`;

const EDGE_STYLE = `
  :host { all: initial !important; display: block !important; position: fixed !important; inset: 0 !important;
    margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important;
    z-index: 2147483647 !important; pointer-events: none !important; }
  #vignette { position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 0 0 2px rgba(217,167,74,.6), inset 0 0 80px rgba(217,167,74,.10);
    animation: fade .3s ease-out both; }
  @keyframes fade { from { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { #vignette { animation: none !important; } }
`;
