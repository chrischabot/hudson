import type { Page } from "playwright";

interface Barrier {
	readonly rule: "name" | "size" | "contrast" | "overflow" | "overlap" | "heading" | "focus";
	readonly what: string;
	readonly detail: string;
}

const inspect = (selector: string): Barrier[] => {
	const root = document.querySelector(selector);
	if (!root) return [{ rule: "name", what: selector, detail: "This part is not on the page." }];
	const found: Barrier[] = [];
	const shown = (element: Element) => {
		const box = element.getBoundingClientRect();
		return (
			box.width > 1 &&
			box.height > 1 &&
			element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
			!element.closest("[inert]")
		);
	};
	const say = (element: Element) =>
		`${element.getAttribute("data-slot") ?? element.tagName.toLowerCase()} “${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replaceAll(/\s+/gu, " ").slice(0, 60)}”`;
	const nameOf = (element: Element) => {
		const by = (element.getAttribute("aria-labelledby") ?? "")
			.split(/\s+/u)
			.map((id) => document.getElementById(id)?.textContent ?? "")
			.join(" ");
		const labels =
			element instanceof HTMLInputElement ||
			element instanceof HTMLTextAreaElement ||
			element instanceof HTMLSelectElement
				? [...(element.labels ?? [])].map((label) => label.textContent).join(" ")
				: (element.textContent ?? "");
		return `${by}${element.getAttribute("aria-label") ?? ""}${labels}${element.getAttribute("title") ?? ""}`.trim();
	};
	const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
	const rgba = (color: string): readonly number[] => {
		if (!pixel) return [0, 0, 0, 1];
		pixel.clearRect(0, 0, 1, 1);
		pixel.fillStyle = color;
		pixel.fillRect(0, 0, 1, 1);
		const [r = 0, g = 0, b = 0, a = 0] = pixel.getImageData(0, 0, 1, 1).data;
		return [r, g, b, a / 255];
	};
	const over = (top: readonly number[], below: readonly number[]) => {
		const [r = 0, g = 0, b = 0, a = 0] = top;
		const [x = 0, y = 0, z = 0] = below;
		return [r * a + x * (1 - a), g * a + y * (1 - a), b * a + z * (1 - a), 1];
	};
	const behind = (element: Element): readonly number[] => {
		const layers: (readonly number[])[] = [];
		for (let at: Element | null = element; at; at = at.parentElement) {
			const layer = rgba(getComputedStyle(at).backgroundColor);
			layers.push(layer);
			if (layer[3] === 1) break;
		}
		return layers.reduceRight(
			(below, layer) => over(layer, below),
			rgba(getComputedStyle(document.body).backgroundColor),
		);
	};
	const light = (color: readonly number[]) => {
		const [r = 0, g = 0, b = 0] = color.slice(0, 3).map((part) => {
			const share = part / 255;
			return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const controls =
		"button,a[href],input:not([type=hidden]),textarea,select,summary,[role=button],[role=tab],[role=menuitem],[role=slider],[role=checkbox],[role=radio]";
	for (const element of root.querySelectorAll(controls)) {
		if (!shown(element)) continue;
		if (nameOf(element) === "")
			found.push({ rule: "name", what: say(element), detail: element.outerHTML.slice(0, 160) });
		const area = element.closest("label") ?? element;
		const box = area.getBoundingClientRect();
		const x = box.left + box.width / 2;
		const y = box.top + box.height / 2;
		if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
		const reach = (dx: number, dy: number) => {
			const hit = document.elementFromPoint(x + dx, y + dy);
			return !!hit && (area.contains(hit) || hit.contains(element));
		};
		const inText = getComputedStyle(element).display === "inline";
		if (
			!inText &&
			(box.width < 24 || box.height < 24) &&
			!(reach(-11, 0) && reach(11, 0) && reach(0, -11) && reach(0, 11))
		)
			found.push({
				rule: "size",
				what: say(element),
				detail: `${Math.round(box.width)} × ${Math.round(box.height)}`,
			});
	}
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const measured = new Set<Element>();
	const lines: {
		readonly element: Element;
		readonly layer: Element | null;
		readonly box: DOMRect;
	}[] = [];
	const layerOf = (element: Element) => {
		for (let at: Element | null = element; at; at = at.parentElement) {
			const { position, zIndex } = getComputedStyle(at);
			if (position === "fixed" || position === "sticky" || zIndex !== "auto") return at;
		}
		return null;
	};
	const clipOf = (element: Element, text: DOMRect) => {
		let left = 0;
		let right = innerWidth;
		let top = 0;
		let bottom = innerHeight;
		let cut = false;
		let reachable = false;
		for (let at: Element | null = element; at; at = at.parentElement) {
			const style = getComputedStyle(at);
			if (style.overflowX === "visible") continue;
			const box = at.getBoundingClientRect();
			left = Math.max(left, box.left);
			right = Math.min(right, box.right);
			top = Math.max(top, box.top);
			bottom = Math.min(bottom, box.bottom);
			reachable ||= style.textOverflow === "ellipsis" || style.overflowX !== "hidden";
			cut ||= !reachable && (text.right > box.right + 2 || text.left < box.left - 2);
		}
		cut ||= !reachable && (text.right > innerWidth + 2 || text.left < -2);
		return { left, right, top, bottom, cut };
	};
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const element = node.parentElement;
		if (!element || !node.textContent?.trim() || measured.has(element) || !shown(element)) continue;
		measured.add(element);
		if (element.closest(":disabled,[aria-disabled=true],[aria-hidden=true],iframe")) continue;
		const range = document.createRange();
		range.selectNodeContents(node);
		const hidden = [element, element.parentElement].some(
			(at) => at && getComputedStyle(at).clipPath.startsWith("inset(50%"),
		);
		for (const box of hidden ? [] : range.getClientRects()) {
			const clip = clipOf(element, box);
			const middle = box.top + box.height / 2;
			if (box.width < 2 || middle < clip.top || middle > clip.bottom) continue;
			if (clip.cut)
				found.push({
					rule: "overflow",
					what: say(element),
					detail: `text ${Math.round(box.left)} to ${Math.round(box.right)} is cut at ${Math.round(clip.left)} to ${Math.round(clip.right)}`,
				});
			const shownBox = new DOMRect(
				Math.max(box.left, clip.left),
				box.top,
				Math.max(0, Math.min(box.right, clip.right) - Math.max(box.left, clip.left)),
				box.height,
			);
			const layer = layerOf(element);
			lines.push({ element, layer, box: shownBox });
			const y = shownBox.top + shownBox.height / 2;
			for (const x of [shownBox.left + 2, shownBox.right - 2]) {
				const hit = document.elementFromPoint(x, y);
				if (!hit || hit.contains(element) || element.contains(hit) || layerOf(hit) !== layer)
					continue;
				if (hit.closest("label") === element.closest("label") && hit.closest("label")) continue;
				if (getComputedStyle(hit).position === "absolute") continue;
				found.push({
					rule: "overlap",
					what: `${say(element)} under ${say(hit)}`,
					detail: `at ${Math.round(x)}, ${Math.round(y)}`,
				});
			}
		}
		const style = getComputedStyle(element);
		let faint = 1;
		for (let at: Element | null = element; at; at = at.parentElement)
			faint *= Number(getComputedStyle(at).opacity);
		const ground = behind(element);
		const [r = 0, g = 0, b = 0, a = 1] = rgba(style.color);
		const ink = over([r, g, b, a * faint], ground);
		const [high = 0, low = 0] = [light(ink), light(ground)].toSorted((left, right) => right - left);
		const ratio = (high + 0.05) / (low + 0.05);
		const size = Number.parseFloat(style.fontSize);
		const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
		if (ratio < (large ? 3 : 4.5))
			found.push({ rule: "contrast", what: say(element), detail: ratio.toFixed(2) });
	}
	for (const [index, one] of lines.entries())
		for (const other of lines.slice(index + 1)) {
			if (one.layer !== other.layer || one.element === other.element) continue;
			const wide =
				Math.min(one.box.right, other.box.right) - Math.max(one.box.left, other.box.left);
			const tall =
				Math.min(one.box.bottom, other.box.bottom) - Math.max(one.box.top, other.box.top);
			if (wide > 3 && tall > 6)
				found.push({
					rule: "overlap",
					what: `${say(one.element)} and ${say(other.element)}`,
					detail: `${Math.round(wide)} × ${Math.round(tall)}`,
				});
		}
	if (document.documentElement.scrollWidth > innerWidth + 1)
		found.push({
			rule: "overflow",
			what: "page",
			detail: `${document.documentElement.scrollWidth} in ${innerWidth}`,
		});
	for (const element of root.querySelectorAll("*")) {
		if (!shown(element) || element.closest("svg,iframe")) continue;
		const box = element.getBoundingClientRect();
		if (box.right <= innerWidth + 1 && box.left >= -1) continue;
		let scrolls = false;
		for (let at = element.parentElement; at; at = at.parentElement) {
			const { overflowX } = getComputedStyle(at);
			if (overflowX === "auto" || overflowX === "scroll" || overflowX === "hidden") {
				const edge = at.getBoundingClientRect();
				scrolls = edge.right <= innerWidth + 1 && edge.left >= -1;
				break;
			}
		}
		if (!scrolls) {
			found.push({
				rule: "overflow",
				what: say(element),
				detail: `${Math.round(box.left)} to ${Math.round(box.right)} in ${innerWidth}`,
			});
			break;
		}
	}
	let level = 0;
	for (const element of root.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
		if (!shown(element)) continue;
		const next = Number(element.tagName.slice(1));
		if (level > 0 && next > level + 1)
			found.push({ rule: "heading", what: say(element), detail: `h${level} to h${next}` });
		level = next;
	}
	return found;
};

export const barriers = (page: Page, root = "main") => page.evaluate(inspect, root);

const focusedNow = (selector: string): (Barrier & { readonly key: string }) | null => {
	const element = document.activeElement;
	if (!element || element === document.body || !element.closest(selector)) return null;
	const box = element.getBoundingClientRect();
	const x = Math.min(Math.max(box.left + box.width / 2, 1), innerWidth - 1);
	const y = Math.min(Math.max(box.top + Math.min(box.height / 2, 40), 1), innerHeight - 1);
	const hit = document.elementFromPoint(x, y);
	const ring = (
		[[element], [element, "::after"], [element.parentElement], [element.closest("label")]] as const
	).some(([at, part]) => {
		if (!at) return false;
		const style = getComputedStyle(at, part);
		return (
			(style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) >= 2) ||
			(at === element && !part && style.boxShadow !== "none")
		);
	});
	const inView = box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
	const clear = !!hit && (element.contains(hit) || hit.contains(element));
	const words = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
	return {
		key: `${element.getAttribute("data-slot") ?? element.tagName} ${words.slice(0, 80)} ${Math.round(box.left)},${Math.round(box.top + scrollY)}`,
		rule: "focus",
		what: `${element.getAttribute("data-slot") ?? element.tagName.toLowerCase()} “${words.slice(0, 60)}”`,
		detail: [inView ? "" : "off screen", clear ? "" : "covered", ring ? "" : "no visible ring"]
			.filter(Boolean)
			.join(", "),
	};
};

export async function tabThrough(page: Page, root = "main", most = 80) {
	const order: string[] = [];
	const lost: Barrier[] = [];
	await page.evaluate((selector) => {
		const part = document.querySelector<HTMLElement>(selector);
		part?.setAttribute("tabindex", "-1");
		part?.focus();
	}, root);
	for (let press = 0; press < most; press++) {
		await page.keyboard.press("Tab");
		const seen = await page.evaluate(focusedNow, root);
		if (!seen) break;
		if (order.at(-1) === seen.key) continue;
		if (order.includes(seen.key)) break;
		order.push(seen.key);
		if (seen.detail) lost.push({ rule: seen.rule, what: seen.what, detail: seen.detail });
	}
	return { order, lost };
}

const SIZES = [
	[1024, 768],
	[390, 844],
	[320, 568],
] as const;

export async function everyWay(page: Page, where: string, root = "main") {
	const before = page.viewportSize() ?? { width: 1632, height: 1020 };
	const problems = new Map<string, string[]>();
	const note = (at: string, found: readonly Barrier[]) => {
		for (const { detail, rule, what } of found) {
			const key = `${where}: ${rule}: ${what} ${detail}`;
			problems.set(key, [...(problems.get(key) ?? []), at]);
		}
	};
	const look = async (at: string, width: number, height: number) => {
		await page.setViewportSize({ width, height });
		await page.waitForTimeout(250);
		note(at, await barriers(page, root));
		if (process.env.HUDSON_LOOK)
			await page.screenshot({
				path: `${process.env.HUDSON_LOOK}/${`${where} ${at}`.replaceAll(" ", "-")}.png`,
			});
	};
	for (const theme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
		for (const [width, height] of [[before.width, before.height] as const, ...SIZES])
			await look(`${theme} ${width}`, width, height);
	}
	await page.emulateMedia({ colorScheme: null, reducedMotion: null });
	await page.evaluate(() => {
		document.documentElement.dir = "rtl";
	});
	await look("right to left", 390, 844);
	await page.evaluate(() => {
		document.documentElement.removeAttribute("dir");
	});
	await page.setViewportSize(before);
	return [...problems].map(([problem, at]) => `${problem} ← ${at.join(", ")}`);
}
