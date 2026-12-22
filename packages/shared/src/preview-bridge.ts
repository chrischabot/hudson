import * as Schema from "effect/Schema";

const Box = { x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite };
const Spot = Schema.Struct({
	label: Schema.String,
	target: Schema.String,
	quote: Schema.String,
	x: Schema.Finite,
	y: Schema.Finite,
	...{ left: Schema.Finite, top: Schema.Finite, width: Schema.Finite, height: Schema.Finite },
});
export type PreviewSpot = typeof Spot.Type;
const Found = Schema.Struct({
	found: Schema.Boolean,
	text: Schema.String,
	...Box,
});
export const previewReplies = {
	hit: Schema.NullOr(Spot),
	targets: Schema.Array(Spot),
	locate: Schema.Array(Found),
	reveal: Schema.Boolean,
	scroll: Schema.Boolean,
	route: Schema.Boolean,
	act: Schema.Boolean,
} as const;
export type PreviewOp = keyof typeof previewReplies;

const PreviewAct = Schema.Struct({
	kind: Schema.Literals(["click", "input", "scroll"]),
	target: Schema.String,
	label: Schema.String,
	value: Schema.String.check(Schema.isMaxLength(4_000)),
	checked: Schema.Boolean,
	top: Schema.Finite,
	left: Schema.Finite,
});

export const PreviewNews = Schema.Union([
	Schema.Struct({ event: Schema.Literal("act"), act: PreviewAct }),
	Schema.Struct({
		event: Schema.Literal("ready"),
		route: Schema.String,
		routes: Schema.Array(Schema.Struct({ label: Schema.String, route: Schema.String })),
	}),
	Schema.Struct({ event: Schema.Literal("layout") }),
	Schema.Struct({ event: Schema.Literal("route"), route: Schema.String }),
	Schema.Struct({ event: Schema.Literal("escape") }),
]);
export type PreviewNews = typeof PreviewNews.Type;

// invariant(mission-control-04): this function is sent as text into the isolated page, so it may use nothing from its module. It speaks only over the private port the host hands it before any page script runs, and everything it reports is treated as untrusted page content.
function previewBridge(expectedOrigin?: string): void {
	const doc = document;
	const own = window;
	for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"])
		Object.defineProperty(own, name, { value: undefined });
	const host = own.parent;
	const Channel = own.MessageChannel;
	const portPost = own.MessagePort.prototype.postMessage;
	const hostPost = host?.postMessage;
	if (!host || host === own || !Channel || !portPost || !hostPost) return;
	const clean = (text: string | null | undefined, limit: number) =>
		(text ?? "").replace(/\s+/gu, " ").trim().slice(0, limit);
	const HEADINGS = "h1,h2,h3,h4,h5,h6,[role=heading],legend,figcaption,caption";
	const named = (element: Element): string => {
		const label = element.getAttribute("aria-label");
		if (label) return clean(label, 120);
		const by = element.getAttribute("aria-labelledby");
		const source = by ? doc.getElementById(by.split(/\s+/u)[0] ?? "") : null;
		if (source) return clean(source.textContent, 120);
		if (element.matches(HEADINGS)) return clean(element.textContent, 120);
		if (element.matches("button,a,label,summary,input,select,textarea,th,[role=button]"))
			return clean(
				element.textContent || element.getAttribute("placeholder") || element.getAttribute("name"),
				120,
			);
		if (element.matches("img")) return clean(element.getAttribute("alt"), 120);
		if (element.matches("article,section,aside,nav,figure,form,fieldset,li,tr,td,dialog,[id]")) {
			const heading = element.querySelector(HEADINGS);
			if (heading) return clean(heading.firstChild?.textContent || heading.textContent, 120);
		}
		return "";
	};
	const pathOf = (element: Element): string => {
		const parts: string[] = [];
		let at: Element | null = element;
		while (at && at !== doc.documentElement && parts.length < 12) {
			if (at.id && doc.querySelectorAll(`#${CSS.escape(at.id)}`).length === 1) {
				parts.unshift(`${at.tagName.toLowerCase()}#${CSS.escape(at.id)}`);
				break;
			}
			const tag = at.tagName.toLowerCase();
			if (tag === "body") {
				parts.unshift("body");
				break;
			}
			const peers = [...(at.parentElement?.children ?? [])].filter(
				(p) => p.tagName === at?.tagName,
			);
			parts.unshift(peers.length > 1 ? `${tag}:nth-of-type(${peers.indexOf(at) + 1})` : tag);
			at = at.parentElement;
		}
		return parts.join(" > ");
	};
	const visibleText = (element: Element) => {
		const words: string[] = [];
		const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node && words.length < 80; node = walker.nextNode())
			if (!node.parentElement?.closest("script,style,[hidden]")) words.push(node.textContent ?? "");
		return clean(words.join(" "), 300);
	};
	const spotOf = (element: Element, left?: number, top?: number) => {
		const box = element.getBoundingClientRect();
		const share = (value: number, size: number) =>
			size > 0 ? Math.min(1, Math.max(0, value / size)) : 0.5;
		return {
			label: named(element) || clean(element.textContent, 60) || element.tagName.toLowerCase(),
			target: pathOf(element),
			quote: visibleText(element),
			x: left === undefined ? 0.5 : share(left - box.left, box.width),
			y: top === undefined ? 0.5 : share(top - box.top, box.height),
			left: box.left,
			top: box.top,
			width: box.width,
			height: box.height,
		};
	};
	const resolve = (selector: string) => {
		try {
			const found = doc.querySelectorAll(selector);
			return found.length === 1 ? found[0] : undefined;
		} catch {
			return undefined;
		}
	};
	const PRESSABLE =
		"button,a,summary,label,[role=button],[role=tab],[role=menuitem],input[type=submit]";
	const NAMED = `${HEADINGS},article,section,nav,aside,figure,form,fieldset,button,a,img,[aria-label],[id]`;
	// invariant(mission-control-04): a place that is gone is found again only as the same kind of thing with the same name. A menu entry that happens to share the name of a removed card is not that card.
	const find = (selector: string, label: string) => {
		const direct = selector ? resolve(selector) : undefined;
		if (direct && named(direct) === label) return direct;
		const kind = /([a-z][a-z0-9-]*)(?:#[^ ]*|:nth-of-type\(\d+\))?$/u.exec(selector)?.[1];
		const alike = [...doc.querySelectorAll(NAMED)].filter(
			(e) => named(e) === label && e.tagName.toLowerCase() === kind,
		);
		const outer = alike.filter((e) => !alike.some((other) => other !== e && other.contains(e)));
		return outer.length === 1 ? outer[0] : direct && !label ? direct : undefined;
	};
	const ops: Record<string, (args: Record<string, unknown>) => unknown> = {
		hit: ({ x, y }) => {
			const at = doc.elementFromPoint(Number(x), Number(y));
			if (!at) return null;
			const room = own.innerWidth * own.innerHeight * 0.6;
			let pick = at;
			for (let up: Element | null = at; up && up !== doc.body; up = up.parentElement) {
				const { height, width } = up.getBoundingClientRect();
				if (width * height > room) break;
				if (named(up)) {
					pick = up;
					if (!up.matches(HEADINGS)) break;
				}
			}
			return spotOf(pick, Number(x), Number(y));
		},
		targets: () =>
			[...doc.querySelectorAll(NAMED)]
				.filter((e) => {
					const { height, width } = e.getBoundingClientRect();
					return width > 0 && height > 0 && named(e) !== "";
				})
				.slice(0, 200)
				.map((e) => spotOf(e)),
		locate: ({ anchors }) =>
			(Array.isArray(anchors) ? anchors : []).map((anchor) => {
				const element = find(String(anchor.target), String(anchor.label));
				if (!element) return { found: false, text: "", x: 0, y: 0, width: 0, height: 0 };
				const box = element.getBoundingClientRect();
				return {
					found: true,
					text: visibleText(element),
					x: box.left,
					y: box.top,
					width: box.width,
					height: box.height,
				};
			}),
		reveal: ({ label, target }) => {
			const element = find(String(target), String(label));
			element?.scrollIntoView({ block: "center", inline: "center" });
			return element !== undefined;
		},
		scroll: ({ left, top, x, y }) => {
			let at: Element | null = doc.elementFromPoint(Number(x), Number(y));
			while (at && at.scrollHeight <= at.clientHeight) at = at.parentElement;
			(at && at !== doc.body ? at : own).scrollBy(Number(left), Number(top));
			return true;
		},
		route: ({ route }) => {
			own.location.replace(String(route) || "#");
			return true;
		},
		act: ({ checked, kind, label, left, target, top, value }) => {
			if (kind === "scroll") {
				const room = doc.documentElement;
				own.scrollTo(
					Number(left) * (room.scrollWidth - own.innerWidth),
					Number(top) * (room.scrollHeight - own.innerHeight),
				);
				return true;
			}
			const element = resolve(String(target)) ?? find(String(target), String(label));
			if (!(element instanceof HTMLElement)) return false;
			if (kind === "click") {
				element.click();
				return true;
			}
			if (element instanceof HTMLInputElement && /^(?:checkbox|radio)$/u.test(element.type))
				element.checked = checked === true;
			else if (
				element instanceof HTMLInputElement ||
				element instanceof HTMLTextAreaElement ||
				element instanceof HTMLSelectElement
			)
				element.value = String(value);
			else return false;
			element.dispatchEvent(new Event("input", { bubbles: true }));
			element.dispatchEvent(new Event("change", { bubbles: true }));
			return true;
		},
	};
	const routes = () => {
		const seen = new Map<string, string>();
		for (const link of doc.querySelectorAll('a[href^="#/"]')) {
			const route = link.getAttribute("href") ?? "";
			const label = clean(link.textContent, 60);
			if (label && !seen.has(route)) seen.set(route, label);
		}
		return [...seen].slice(0, 40).map(([route, label]) => ({ label, route }));
	};
	const open = (port: MessagePort) => {
		const tell = (news: unknown) => portPost.call(port, { news });
		port.onmessage = ({ data }) => {
			const run = ops[String(data?.op)];
			let reply: unknown = null;
			try {
				reply = run ? run(data.args ?? {}) : null;
			} catch {}
			portPost.call(port, { id: data?.id, reply });
		};
		let due = false;
		const moved = () => {
			if (due) return;
			due = true;
			own.requestAnimationFrame(() => {
				due = false;
				tell({ event: "layout" });
			});
		};
		const ready = () => {
			own.addEventListener("scroll", moved, { capture: true, passive: true });
			own.addEventListener("resize", moved);
			new ResizeObserver(moved).observe(doc.documentElement);
			new MutationObserver(moved).observe(doc.documentElement, {
				attributes: true,
				childList: true,
				subtree: true,
			});
			own.addEventListener("hashchange", () =>
				tell({ event: "route", route: own.location.hash.slice(0, 200) }),
			);
			const act = (kind: string, element: Element | null, more: Record<string, unknown> = {}) =>
				tell({
					event: "act",
					act: {
						kind,
						target: element ? pathOf(element) : "",
						label: element ? named(element) : "",
						value: "",
						checked: false,
						top: 0,
						left: 0,
						...more,
					},
				});
			doc.addEventListener(
				"click",
				({ isTrusted, target }) => {
					const pressed = target instanceof Element ? target.closest(PRESSABLE) : null;
					if (isTrusted && pressed) act("click", pressed);
				},
				true,
			);
			doc.addEventListener(
				"input",
				({ isTrusted, target }) => {
					if (!isTrusted || !(target instanceof Element)) return;
					const field = target as HTMLInputElement;
					if (field.type === "password" || field.type === "file") return;
					act("input", target, {
						value: String(field.value ?? "").slice(0, 4_000),
						checked: field.checked === true,
					});
				},
				true,
			);
			let turned = 0;
			for (const name of ["wheel", "touchmove", "keydown", "pointerdown"])
				own.addEventListener(
					name,
					({ isTrusted, timeStamp }) => {
						if (isTrusted) turned = timeStamp;
					},
					{ capture: true, passive: true },
				);
			own.addEventListener(
				"scroll",
				({ target, timeStamp }) => {
					if (target !== doc || timeStamp - turned > 900) return;
					const room = doc.documentElement;
					const share = (at: number, size: number) => (size > 0 ? at / size : 0);
					act("scroll", null, {
						top: share(own.scrollY, room.scrollHeight - own.innerHeight),
						left: share(own.scrollX, room.scrollWidth - own.innerWidth),
					});
				},
				{ passive: true },
			);
			own.addEventListener("keydown", (event) => {
				if (event.key === "Escape" && !event.defaultPrevented) tell({ event: "escape" });
			});
			tell({ event: "ready", route: own.location.hash.slice(0, 200), routes: routes() });
		};
		if (doc.readyState === "loading")
			doc.addEventListener("DOMContentLoaded", ready, { once: true });
		else ready();
	};
	const channel = new Channel();
	open(channel.port1);
	Reflect.apply(hostPost, host, [
		{ hudsonPreviewConnect: true },
		expectedOrigin && expectedOrigin.length > 0 ? expectedOrigin : "*",
		[channel.port2],
	]);
}

export const previewBridgeSource = (parentOrigin?: string): string =>
	`(${previewBridge.toString()})(${parentOrigin ? JSON.stringify(parentOrigin).replace(/</gu, "\\u003c") : ""})`;
