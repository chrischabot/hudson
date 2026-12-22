import * as Component from "@effect/ui/Component";
import * as Mount from "@effect/ui/Mount";
import type { ThemeMode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
	escapeHtml,
	FORBIDDEN_HTML_ATTRS,
	FORBIDDEN_HTML_TAGS,
	loadDomPurify,
	setBoundedCache,
} from "./markdown-media.ts";

export interface RenderedMermaid {
	readonly diagram: string;
	readonly svg: string;
	readonly css?: string | undefined;
	readonly engine: "mermaid" | "fallback";
}

const MAX_MERMAID_CACHE = 128;
const mermaidCaches = new WeakMap<Document, Map<string, RenderedMermaid>>();
let mermaidTheme: ThemeMode | null = null;
let mermaidFont: string | undefined;
let mermaidRenderSeq = 0;
let mermaidMountSeq = 0;

const PIE_COLORS = [
	"#8ebeff",
	"#f0c674",
	"#90c79f",
	"#ff9898",
	"#c3a6ff",
	"#7fd3d0",
	"#f5a97f",
	"#bdbdbd",
	"#e6a1c8",
	"#b5d67c",
	"#9fb4d9",
	"#d9c49f",
];

const MERMAID_CSS_PROPERTIES = new Set([
	"fill",
	"fill-opacity",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-dasharray",
	"stroke-dashoffset",
	"stroke-linecap",
	"stroke-linejoin",
	"opacity",
	"color",
	"background-color",
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"text-anchor",
	"dominant-baseline",
	"alignment-baseline",
	"text-decoration",
	"letter-spacing",
	"shape-rendering",
	"paint-order",
]);

const UNSAFE_CSS_VALUE_RE =
	/url\(\s*['"]?(?!#)|@|\\|<|expression\s*\(|image(?:-set)?\s*\(|element\s*\(/i;

function scopedSelector(selector: string, rootSelector: string): boolean {
	const trimmed = selector.trim();
	if (!trimmed.startsWith(rootSelector)) return false;
	const rest = trimmed.slice(rootSelector.length);
	if (rest.length > 0 && !/^[\s.>:[]/.test(rest)) return false;
	return !/^\s*[~+]/.test(rest) && !/[{}<@\\]/.test(rest);
}

export function filterMermaidCss(css: string, svgId: string): string {
	const rootSelector = `#${svgId}`;
	const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const rules: string[] = [];
	for (const match of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const selectors = (match[1] ?? "").split(",");
		if (selectors.some((selector) => !scopedSelector(selector, rootSelector))) continue;
		const declarations = (match[2] ?? "").split(";").flatMap((declaration) => {
			const colon = declaration.indexOf(":");
			if (colon === -1) return [];
			const property = declaration.slice(0, colon).trim().toLowerCase();
			const value = declaration.slice(colon + 1).trim();
			if (!MERMAID_CSS_PROPERTIES.has(property) || value.length === 0) return [];
			if (UNSAFE_CSS_VALUE_RE.test(value)) return [];
			return [`${property}:${value}`];
		});
		if (declarations.length === 0) continue;
		rules.push(
			`${selectors.map((selector) => selector.trim()).join(",")}{${declarations.join(";")}}`,
		);
	}
	return rules.join("\n");
}

export async function sanitizeMermaidSvg(rawSvg: string): Promise<string> {
	if (rawSvg.trim().length === 0) return "";
	const purifier = await loadDomPurify();
	if (purifier === null) return "";
	try {
		const purified = purifier.sanitize(rawSvg, {
			USE_PROFILES: { svg: true, svgFilters: true },
			SAFE_FOR_TEMPLATES: true,
			FORBID_TAGS: ["foreignObject", "foreignobject", ...FORBIDDEN_HTML_TAGS],
			FORBID_ATTR: [...FORBIDDEN_HTML_ATTRS],
		});
		return purified.trimStart().toLowerCase().startsWith("<svg") ? purified : "";
	} catch {
		return "";
	}
}

function documentFontFamily(): string | undefined {
	const body = globalThis.document?.body;
	if (body === undefined || body === null) return undefined;
	const family = globalThis.getComputedStyle?.(body).fontFamily ?? "";
	return family.length > 0 && !UNSAFE_CSS_VALUE_RE.test(family) ? family : undefined;
}

export async function renderMermaid(
	diagram: string,
	id = "hudson-mermaid",
	theme: ThemeMode = "light",
): Promise<RenderedMermaid> {
	const doc = globalThis.window?.document;
	const cacheKey = `${theme}\0${id}\0${diagram}`;
	const cached = doc && mermaidCaches.get(doc)?.get(cacheKey);
	if (cached !== undefined) return cached;
	const fallback: RenderedMermaid = {
		diagram,
		svg: `<pre class="hudson-mermaid-fallback">${escapeHtml(diagram)}</pre>`,
		engine: "fallback",
	};
	if (!doc) return fallback;
	try {
		const mod = await import("mermaid");
		if (doc !== globalThis.window?.document) return fallback;
		const api = mod.default ?? mod;
		const fontFamily = documentFontFamily();
		if (mermaidTheme !== theme || mermaidFont !== fontFamily) {
			const surface = theme === "dark" ? "#191919" : "#ffffff";
			api.initialize({
				startOnLoad: false,
				securityLevel: "strict",
				htmlLabels: false,
				flowchart: { htmlLabels: false },
				theme: theme === "dark" ? "dark" : "default",
				darkMode: theme === "dark",
				...(fontFamily !== undefined ? { fontFamily } : {}),
				themeVariables: {
					...(fontFamily !== undefined ? { fontFamily } : {}),
					...Object.fromEntries(PIE_COLORS.map((color, index) => [`pie${index + 1}`, color])),
					pieSectionTextColor: "#1a1a1a",
					pieStrokeColor: surface,
					pieOuterStrokeColor: surface,
					pieStrokeWidth: "1px",
					pieOuterStrokeWidth: "1px",
					pieOpacity: "1",
				},
			});
			mermaidTheme = theme;
			mermaidFont = fontFamily;
		}
		const renderId = `${id}-${++mermaidRenderSeq}`;
		const rendered = await api.render(renderId, diagram);
		const safeSvg = await sanitizeMermaidSvg(rendered.svg);
		if (doc !== globalThis.window?.document || safeSvg.length === 0) return fallback;
		const rawCss = (/<style[^>]*>([\s\S]*?)<\/style>/i.exec(rendered.svg)?.[1] ?? "")
			.replace(/&gt;/g, ">")
			.replace(/&lt;/g, "<")
			.replace(/&quot;/g, '"')
			.replace(/&#39;|&apos;/g, "'")
			.replace(/&amp;/g, "&");
		const result: RenderedMermaid = {
			diagram,
			svg: safeSvg,
			css: filterMermaidCss(rawCss, renderId),
			engine: "mermaid",
		};
		let cache = mermaidCaches.get(doc);
		if (!cache) {
			cache = new Map();
			mermaidCaches.set(doc, cache);
		}
		setBoundedCache(cache, cacheKey, result, MAX_MERMAID_CACHE);
		return result;
	} catch {
		return fallback;
	}
}

function scopeDiagram(root: SVGSVGElement, css: string): string {
	const prefix = `hudson-diagram-${++mermaidMountSeq}-`;
	const ids = new Map<string, string>();
	const nodes = [root, ...root.querySelectorAll("*")];
	let sequence = 0;
	for (const node of nodes) {
		if (!node.id) continue;
		const next = prefix + sequence++;
		if (!ids.has(node.id)) ids.set(node.id, next);
		node.id = next;
	}
	const fragment = (original: string, id: string) => {
		const local = ids.get(id);
		return local === undefined ? original : `#${local}`;
	};
	const urls = (value: string) =>
		value.replace(/url\(\s*(["']?)#([^"'\s)]+)\1\s*\)/giu, (original, _quote, id: string) => {
			const local = ids.get(id);
			return local === undefined ? original : `url(#${local})`;
		});
	for (const node of nodes) {
		for (const attr of node.attributes) {
			const value = attr.value;
			if (attr.localName === "href" && value.startsWith("#")) {
				attr.value = fragment(value, value.slice(1));
			} else if (attr.name === "aria-labelledby" || attr.name === "aria-describedby") {
				attr.value = value.replace(/\S+/gu, (id) => ids.get(id) ?? id);
			} else if (/url\(/iu.test(value)) {
				attr.value = urls(value);
			}
		}
	}
	return css.replace(
		/([^{}]+)\{([^{}]*)\}/gu,
		(_rule, selectors: string, body: string) =>
			`${selectors.replace(/#([\w-]+)/gu, fragment)}{${urls(body)}}`,
	);
}

function showMermaid(node: HTMLElement, svg: string, css: string | undefined): void {
	node.setAttribute("data-engine", "mermaid");
	node.innerHTML = svg;
	const root = node.querySelector("svg");
	if (root === null) return;
	const scopedCss = scopeDiagram(root, css ?? "");
	if (scopedCss.length === 0) return;
	const style = node.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "style");
	style.textContent = scopedCss;
	root.prepend(style);
}

export const MermaidBlockMount = Mount.make(
	"HudsonMermaidBlock",
	{
		args: {
			blockId: Schema.String,
			diagram: Schema.String,
			theme: Schema.optional(Schema.String),
			svg: Schema.optional(Schema.String),
			css: Schema.optional(Schema.String),
			engine: Schema.optional(Schema.String),
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			const handle = yield* FiberHandle.make();
			let lastKey: string | null = null;

			const apply = (next: typeof args) =>
				Effect.gen(function* () {
					const nextKey = `${next.blockId}\0${next.theme ?? ""}\0${next.diagram}\0${next.engine ?? ""}\0${next.svg ?? ""}`;
					if (nextKey === lastKey) return;
					lastKey = nextKey;
					const theme: ThemeMode = next.theme === "dark" ? "dark" : "light";
					const hadDiagram = node.getAttribute("data-engine") === "mermaid";
					if (!hadDiagram) {
						node.setAttribute("data-engine", "pending");
						node.textContent = next.diagram;
					}
					yield* FiberHandle.run(
						handle,
						Effect.tryPromise<RenderedMermaid>(() =>
							next.engine === "mermaid" && next.svg !== undefined && next.svg.length > 0
								? sanitizeMermaidSvg(next.svg).then((svg): RenderedMermaid => {
										const svgId = /^<svg\b[^>]*?\sid="([^"]+)"/i.exec(svg)?.[1];
										return {
											diagram: next.diagram,
											svg,
											css:
												svgId !== undefined && next.css !== undefined
													? filterMermaidCss(next.css, svgId)
													: undefined,
											engine: svg.length > 0 ? "mermaid" : "fallback",
										};
									})
								: renderMermaid(
										next.diagram,
										`hudson-mmd-${next.blockId.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
										theme,
									),
						).pipe(
							Effect.tap((result) =>
								Effect.sync(() => {
									if (result.engine === "mermaid" && result.svg.length > 0) {
										showMermaid(node, result.svg, result.css);
									} else {
										node.setAttribute("data-engine", "fallback");
										node.textContent = result.diagram;
									}
								}),
							),
							Effect.ignore,
						),
					);
				});

			yield* apply(args);
			yield* Stream.runForEach(changes, (next) => apply(next));
			return Component.noop;
		}),
);
