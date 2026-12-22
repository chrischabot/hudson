import * as Component from "@effect/ui/Component";
import * as Mount from "@effect/ui/Mount";
import type { ThemeMode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

interface DomPurifyLike {
	readonly sanitize: (dirty: string, config?: Readonly<Record<string, unknown>>) => string;
}

function isDomPurifyLike(value: unknown): value is DomPurifyLike {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		"sanitize" in value &&
		typeof (value as { readonly sanitize?: unknown }).sanitize === "function"
	);
}

let domPurifyModulePromise: Promise<unknown | null> | null = null;
const domPurifyDocumentCache = new WeakMap<Document, DomPurifyLike>();

export async function loadDomPurify(): Promise<DomPurifyLike | null> {
	if (domPurifyModulePromise === null) {
		domPurifyModulePromise = import("dompurify")
			.then((mod) => (mod as { readonly default?: unknown }).default ?? mod)
			.catch(() => {
				domPurifyModulePromise = null;
				return null;
			});
	}
	const candidate = await domPurifyModulePromise;
	if (candidate === null || candidate === undefined) return null;

	const win = globalThis.window;
	if (!win?.document) return null;
	const cached = domPurifyDocumentCache.get(win.document);
	if (cached !== undefined) return cached;
	if (typeof candidate === "function") {
		try {
			const created = (candidate as (targetWindow: Window) => unknown)(win);
			if (
				isDomPurifyLike(created) &&
				(created as { readonly isSupported?: unknown }).isSupported !== false
			) {
				domPurifyDocumentCache.set(win.document, created);
				return created;
			}
		} catch {
			return null;
		}
		return null;
	}
	if (
		isDomPurifyLike(candidate) &&
		(candidate as { readonly isSupported?: unknown }).isSupported !== false
	) {
		domPurifyDocumentCache.set(win.document, candidate);
		return candidate;
	}
	return null;
}

export const FORBIDDEN_HTML_TAGS: readonly string[] = [
	"script",
	"style",
	"iframe",
	"object",
	"embed",
	"form",
	"input",
	"button",
	"textarea",
	"select",
	"base",
	"meta",
	"link",
];

export const FORBIDDEN_HTML_ATTRS: readonly string[] = [
	"srcdoc",
	"onerror",
	"onload",
	"onclick",
	"onmouseover",
	"onfocus",
];

export async function sanitizeHtml(rawHtml: string): Promise<string> {
	if (rawHtml.trim().length === 0) return "";
	const purifier = await loadDomPurify();
	if (purifier === null) return "";
	try {
		return purifier.sanitize(rawHtml, {
			SAFE_FOR_TEMPLATES: true,
			FORBID_TAGS: [...FORBIDDEN_HTML_TAGS],
			FORBID_ATTR: [...FORBIDDEN_HTML_ATTRS],
		});
	} catch {
		return "";
	}
}

export function setBoundedCache<K, V>(
	cache: Map<K, V>,
	key: K,
	value: V,
	maxEntries: number,
): void {
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= maxEntries) {
		const oldest = cache.keys().next();
		if (!oldest.done) {
			cache.delete(oldest.value);
		}
	}
	cache.set(key, value);
}

export interface HighlightedToken {
	readonly content: string;
	readonly color?: string | undefined;
	readonly fontStyle?: number | undefined;
}

export interface HighlightedCode {
	readonly lang: string;
	readonly theme: ThemeMode;
	readonly engine: "shiki" | "fallback";
	readonly lines: readonly (readonly HighlightedToken[])[];
}

interface ShikiHighlighterLike {
	readonly codeToTokens: (
		code: string,
		options: { readonly lang: string; readonly theme: string },
	) => {
		readonly tokens: readonly (readonly {
			readonly content: string;
			readonly color?: string;
			readonly fontStyle?: number;
		}[])[];
	};
	readonly loadLanguage?: (lang: string) => Promise<void>;
}

const MAX_HIGHLIGHT_CACHE = 256;
const highlightCache = new Map<string, HighlightedCode>();
let shikiHighlighterPromise: Promise<ShikiHighlighterLike | null> | null = null;
let readyHighlighter: ShikiHighlighterLike | null = null;

export async function loadShikiHighlighter(): Promise<ShikiHighlighterLike | null> {
	if (shikiHighlighterPromise !== null) return shikiHighlighterPromise;
	shikiHighlighterPromise = (async () => {
		try {
			const shiki = await import("shiki");
			const highlighter = await shiki.createHighlighter({
				themes: ["github-light", "github-dark"],
				langs: ["typescript", "javascript", "json", "bash", "markdown", "html", "css"],
			});
			readyHighlighter = highlighter as ShikiHighlighterLike;
			return readyHighlighter;
		} catch {
			return null;
		}
	})();
	return shikiHighlighterPromise;
}

export function fallbackHighlightCode(
	code: string,
	lang: string,
	theme: ThemeMode,
): HighlightedCode {
	const lines = code.split(/\r?\n/).map((line) => [{ content: line }]);
	return {
		lang: lang || "text",
		theme,
		engine: "fallback",
		lines,
	};
}

export function getCachedHighlightedCode(
	code: string,
	lang: string,
	theme: ThemeMode = "dark",
): HighlightedCode | undefined {
	const normalizedLang = lang.trim().toLowerCase() || "text";
	const cacheKey = `${theme}\0${normalizedLang}\0${code}`;
	return highlightCache.get(cacheKey);
}

export function highlightCodeSync(
	code: string,
	lang: string,
	theme: ThemeMode,
): HighlightedCode | undefined {
	const normalizedLang = lang.trim().toLowerCase() || "text";
	if (normalizedLang === "text" || normalizedLang === "plaintext" || code.length === 0) {
		return undefined;
	}
	const cacheKey = `${theme}\0${normalizedLang}\0${code}`;
	const cached = highlightCache.get(cacheKey);
	if (cached !== undefined) return cached.engine === "shiki" ? cached : undefined;
	if (readyHighlighter === null) {
		void highlightCode(code, normalizedLang, theme);
		return undefined;
	}
	try {
		const out = readyHighlighter.codeToTokens(code, {
			lang: normalizedLang,
			theme: theme === "light" ? "github-light" : "github-dark",
		});
		const result: HighlightedCode = {
			lang: normalizedLang,
			theme,
			engine: "shiki",
			lines: out.tokens.map((line) =>
				line.map((token) => ({
					content: token.content,
					color: token.color,
					fontStyle: token.fontStyle,
				})),
			),
		};
		setBoundedCache(highlightCache, cacheKey, result, MAX_HIGHLIGHT_CACHE);
		return result;
	} catch {
		void highlightCode(code, normalizedLang, theme);
		return undefined;
	}
}

export async function highlightCode(
	code: string,
	lang: string,
	theme: ThemeMode = "dark",
): Promise<HighlightedCode> {
	const normalizedLang = lang.trim().toLowerCase() || "text";
	const cacheKey = `${theme}\0${normalizedLang}\0${code}`;
	const cached = highlightCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}
	if (normalizedLang === "text" || normalizedLang === "plaintext" || code.length === 0) {
		const fallback = fallbackHighlightCode(code, normalizedLang, theme);
		setBoundedCache(highlightCache, cacheKey, fallback, MAX_HIGHLIGHT_CACHE);
		return fallback;
	}
	const highlighter = await loadShikiHighlighter();
	if (highlighter !== null) await highlighter.loadLanguage?.(normalizedLang).catch(() => undefined);
	if (highlighter === null) {
		const fallback = fallbackHighlightCode(code, normalizedLang, theme);
		setBoundedCache(highlightCache, cacheKey, fallback, MAX_HIGHLIGHT_CACHE);
		return fallback;
	}
	try {
		const themeName = theme === "light" ? "github-light" : "github-dark";
		const out = highlighter.codeToTokens(code, { lang: normalizedLang, theme: themeName });
		const result: HighlightedCode = {
			lang: normalizedLang,
			theme,
			engine: "shiki",
			lines: out.tokens.map((line) =>
				line.map((token) => ({
					content: token.content,
					color: token.color,
					fontStyle: token.fontStyle,
				})),
			),
		};
		setBoundedCache(highlightCache, cacheKey, result, MAX_HIGHLIGHT_CACHE);
		return result;
	} catch {
		const fallback = fallbackHighlightCode(code, normalizedLang, theme);
		setBoundedCache(highlightCache, cacheKey, fallback, MAX_HIGHLIGHT_CACHE);
		return fallback;
	}
}

export interface RenderedMath {
	readonly formula: string;
	readonly displayMode: boolean;
	readonly html: string;
	readonly engine: "katex" | "fallback";
}

const MAX_MATH_CACHE = 256;
const mathCaches = new WeakMap<Document, Map<string, RenderedMath>>();

export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export async function sanitizeMathHtml(rawHtml: string): Promise<string> {
	if (rawHtml.trim().length === 0) return "";
	const purifier = await loadDomPurify();
	if (purifier === null) return "";
	try {
		return purifier.sanitize(rawHtml, {
			USE_PROFILES: { html: true, mathMl: true, svg: true },
			ADD_FORBID_CONTENTS: ["annotation", "annotation-xml"],
			SAFE_FOR_TEMPLATES: true,
			FORBID_TAGS: [...FORBIDDEN_HTML_TAGS],
			FORBID_ATTR: [...FORBIDDEN_HTML_ATTRS],
		});
	} catch {
		return "";
	}
}

export async function renderMath(formula: string, displayMode = true): Promise<RenderedMath> {
	const doc = globalThis.window?.document;
	const key = `${displayMode ? "D" : "I"}\0${formula}`;
	const cached = doc && mathCaches.get(doc)?.get(key);
	if (cached !== undefined) return cached;
	const fallback: RenderedMath = {
		formula,
		displayMode,
		html: `<code class="hudson-math-fallback">${escapeHtml(formula)}</code>`,
		engine: "fallback",
	};
	if (!doc) return fallback;
	try {
		const mod = await import("katex");
		const katexApi = mod.default ?? mod;
		const rendered = katexApi.renderToString(formula, {
			displayMode,
			output: "mathml",
			throwOnError: false,
			trust: false,
		});
		const cleanHtml = await sanitizeMathHtml(rendered);
		if (doc !== globalThis.window?.document || cleanHtml.trim().length === 0) return fallback;
		const result: RenderedMath = {
			formula,
			displayMode,
			html: cleanHtml,
			engine: "katex",
		};
		let cache = mathCaches.get(doc);
		if (!cache) {
			cache = new Map();
			mathCaches.set(doc, cache);
		}
		setBoundedCache(cache, key, result, MAX_MATH_CACHE);
		return result;
	} catch {
		return fallback;
	}
}

interface MathMountArgs {
	readonly formula: string;
	readonly html?: string | undefined;
	readonly engine?: string | undefined;
}

const mountMath =
	(displayMode: boolean) =>
	(node: HTMLElement, args: MathMountArgs, changes: Stream.Stream<MathMountArgs>) =>
		Effect.gen(function* () {
			const handle = yield* FiberHandle.make();
			let lastKey: string | null = null;
			const show = (engine: string, html: string | null, formula: string) => {
				node.setAttribute("data-engine", engine);
				if (html === null) node.textContent = formula;
				else node.innerHTML = html;
			};
			const apply = (next: MathMountArgs) =>
				Effect.gen(function* () {
					const nextKey = `${next.formula}\0${next.engine ?? ""}\0${next.html ?? ""}`;
					if (nextKey === lastKey) return;
					lastKey = nextKey;
					const cached = mathCaches
						.get(node.ownerDocument)
						?.get(`${displayMode ? "D" : "I"}\0${next.formula}`);
					if (cached?.engine === "katex") {
						yield* FiberHandle.clear(handle);
						show("katex", cached.html, next.formula);
						return;
					}
					show("pending", null, next.formula);
					yield* FiberHandle.run(
						handle,
						Effect.tryPromise(() =>
							next.engine === "katex" && next.html !== undefined && next.html.length > 0
								? sanitizeMathHtml(next.html).then((html) => ({
										html,
										engine: html.trim().length > 0 ? "katex" : "fallback",
									}))
								: renderMath(next.formula, displayMode),
						).pipe(
							Effect.tap(({ html, engine }) =>
								Effect.sync(() => {
									if (engine === "katex" && html.trim().length > 0)
										show("katex", html, next.formula);
									else show("fallback", null, next.formula);
								}),
							),
							Effect.ignore,
						),
					);
				});
			yield* apply(args);
			yield* Stream.runForEach(changes, (next) => apply(next));
			return Component.noop;
		});

const mathMountArgs = {
	formula: Schema.String,
	html: Schema.optional(Schema.String),
	engine: Schema.optional(Schema.String),
};

export const MathBlockMount = Mount.make(
	"HudsonMathBlock",
	{ args: mathMountArgs },
	mountMath(true),
);

export const InlineMathMount = Mount.make(
	"HudsonInlineMath",
	{ args: mathMountArgs },
	mountMath(false),
);

export const MarkdownCodeHighlightMount = Mount.make(
	"HudsonMarkdownCodeHighlight",
	{
		args: {
			code: Schema.String,
			lang: Schema.String,
			theme: Schema.String,
			highlighted: Schema.Boolean,
		},
	},
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			const handle = yield* FiberHandle.make();
			let lastKey: string | null = null;
			const apply = (next: typeof args) =>
				Effect.gen(function* () {
					const nextKey = `${next.theme}\0${next.lang}\0${String(next.highlighted)}\0${next.code}`;
					if (nextKey === lastKey) return;
					lastKey = nextKey;
					if (next.highlighted) return;
					const lang = next.lang.trim().toLowerCase();
					if (lang.length === 0 || lang === "text" || lang === "plaintext") return;
					const theme: ThemeMode = next.theme === "light" ? "light" : "dark";
					yield* FiberHandle.run(
						handle,
						Effect.tryPromise(() => highlightCode(next.code, lang, theme)).pipe(
							Effect.tap((result) =>
								Effect.sync(() => {
									if (result.engine !== "shiki") return;
									const doc = node.ownerDocument;
									const lines = result.lines.map((line, lineIdx) => {
										const lineNode = doc.createElement("span");
										lineNode.setAttribute("data-slot", "code-line");
										for (const token of line) {
											const tokenNode = doc.createElement("span");
											if (token.color !== undefined) tokenNode.style.color = token.color;
											tokenNode.textContent = token.content;
											lineNode.append(tokenNode);
										}
										if (lineIdx < result.lines.length - 1) lineNode.append("\n");
										return lineNode;
									});
									node.replaceChildren(...lines);
									node.setAttribute("data-engine", "shiki");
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
