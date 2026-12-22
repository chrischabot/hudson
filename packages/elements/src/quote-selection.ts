import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { renderIcon } from "@hudson/ui/icons";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const CHAT_FIND_HIGHLIGHT_LIMIT = 2000;

const FORMULA_LEAD_RE = /^[=+\-@\t\r]/;

export function sanitizeSpreadsheetCell(cell: string): string {
	return FORMULA_LEAD_RE.test(cell) ? `'${cell}` : cell;
}

export function sanitizeTabularText(text: string): string {
	return text
		.split("\n")
		.map((line) => line.split("\t").map(sanitizeSpreadsheetCell).join("\t"))
		.join("\n");
}

export function richCopyPayload(
	text: string,
	html?: string | undefined,
): { readonly text: string; readonly html?: string | undefined } {
	const safeText = text.includes("\t") ? sanitizeTabularText(text) : sanitizeSpreadsheetCell(text);
	if (html === undefined) return { text: safeText };
	const safeHtml = html.replace(
		/(<t[dh][^>]*>)([^<]*)(<\/t[dh]>)/gi,
		(_m, open: string, body: string, close: string) =>
			`${open}${sanitizeSpreadsheetCell(body)}${close}`,
	);
	return { text: safeText, html: safeHtml };
}

export function writeClipboardRich(
	win: Window | null | undefined,
	text: string,
	html?: string | undefined,
): Promise<boolean> {
	const payload = richCopyPayload(text, html);
	const clipboard = win?.navigator?.clipboard;
	if (!clipboard) return Promise.resolve(false);
	if (
		payload.html !== undefined &&
		typeof ClipboardItem !== "undefined" &&
		typeof clipboard.write === "function"
	) {
		const item = new ClipboardItem({
			"text/plain": new Blob([payload.text], { type: "text/plain" }),
			"text/html": new Blob([payload.html], { type: "text/html" }),
		});
		return clipboard.write([item]).then(
			() => true,
			() => false,
		);
	}
	if (typeof clipboard.writeText === "function") {
		return clipboard.writeText(payload.text).then(
			() => true,
			() => false,
		);
	}
	return Promise.resolve(false);
}

export function applyChatFindHighlights(
	root: HTMLElement | null,
	query: string,
	activeIndex: number,
): { readonly matchCount: number; readonly activeIndex: number } {
	const cssRegistry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS
		?.highlights;
	const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown })
		.Highlight;
	const trimmed = query.trim();
	if (root === null || trimmed.length === 0) {
		cssRegistry?.delete("chat-find");
		cssRegistry?.delete("chat-find-current");
		return { matchCount: 0, activeIndex: 0 };
	}
	const needle = trimmed.toLowerCase();
	const doc = root.ownerDocument;
	const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const ranges: Range[] = [];
	let current = walker.nextNode();
	while (current !== null && ranges.length < CHAT_FIND_HIGHLIGHT_LIMIT) {
		const value = current.nodeValue ?? "";
		const lower = value.toLowerCase();
		let offset = 0;
		while (offset < lower.length && ranges.length < CHAT_FIND_HIGHLIGHT_LIMIT) {
			const hit = lower.indexOf(needle, offset);
			if (hit === -1) break;
			const range = doc.createRange();
			range.setStart(current, hit);
			range.setEnd(current, hit + trimmed.length);
			ranges.push(range);
			offset = hit + Math.max(1, trimmed.length);
		}
		current = walker.nextNode();
	}
	const clampedIdx =
		ranges.length === 0 ? 0 : Math.max(0, Math.min(ranges.length - 1, activeIndex));
	if (cssRegistry && typeof HighlightCtor === "function") {
		if (ranges.length === 0) {
			cssRegistry.delete("chat-find");
			cssRegistry.delete("chat-find-current");
		} else {
			cssRegistry.set("chat-find", new HighlightCtor(...ranges));
			const active = ranges[clampedIdx];
			if (active) cssRegistry.set("chat-find-current", new HighlightCtor(active));
		}
	}
	return { matchCount: ranges.length, activeIndex: clampedIdx };
}

export interface QuoteSelectionPayload {
	readonly text: string;
	readonly sourceLabel?: string | undefined;
}

export function formatQuotedSnippet(quote: QuoteSelectionPayload): string {
	const clean = quote.text.trim();
	if (clean.length === 0) return "";
	const header = quote.sourceLabel ? `> [${quote.sourceLabel}]\n` : "";
	return `${header}${clean
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n")}\n\n`;
}

export function extractSelectionQuote(root: HTMLElement): QuoteSelectionPayload | null {
	const doc = root.ownerDocument;
	const sel = doc.getSelection?.();
	if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
	const text = sel.toString().trim();
	if (text.length === 0) return null;
	const range = sel.getRangeAt(0);
	const anchor = range.commonAncestorContainer;
	if (!root.contains(anchor)) return null;
	const hostEl =
		anchor instanceof HTMLElement
			? anchor.closest<HTMLElement>("[data-quote-source]")
			: anchor.parentElement?.closest<HTMLElement>("[data-quote-source]");
	return { text, sourceLabel: hostEl?.getAttribute("data-quote-source") ?? undefined };
}

export const QuoteSelectionMount = Mount.makeStream(
	"HudsonQuoteSelection",
	{ args: { enabled: Schema.Boolean } },
	(node: HTMLElement, args, changes) =>
		Stream.callback<QuoteSelectionPayload>((queue) =>
			Effect.gen(function* () {
				let enabled = args.enabled;
				const doc = node.ownerDocument;
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const abort = new AbortController();
						doc.addEventListener(
							"keydown",
							(ev) => {
								if (!enabled || !(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey) return;
								if (ev.key.toLowerCase() !== "e") return;
								const quote = extractSelectionQuote(node);
								if (quote === null) return;
								ev.preventDefault();
								Queue.offerUnsafe(queue, quote);
							},
							{ signal: abort.signal },
						);
						return () => abort.abort();
					}),
					(cleanup) => Effect.sync(cleanup),
				);
				yield* Stream.runForEach(changes, (next) =>
					Effect.sync(() => {
						enabled = next.enabled;
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

export function QuoteSelectionButton<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly visible: boolean;
		readonly label?: string | undefined;
		readonly onQuote: Msg;
	},
) {
	if (!props.visible) return null;
	return h.button
		.attrs({
			type: "button",
			"data-slot": "quote-selection-action",
			title: "Quote selection in composer (Cmd+E)",
			"aria-label": "Quote selection",
		})
		.style({
			display: "inline-flex",
			alignItems: "center",
			gap: "6px",
			padding: "4px 10px",
			borderRadius: "999px",
			border: "1px solid var(--mc-line, #e5e5e7)",
			background: "var(--mc-surface, #ffffff)",
			color: "var(--mc-ink, #17171a)",
			fontSize: "12px",
			cursor: "pointer",
		})
		.on("click", () => props.onQuote)
		.children(renderIcon(h, "return", { size: 13 }), props.label ?? "Quote ⌘E");
}

export interface ContextBreakdown {
	readonly totalTokens: number;
	readonly limitTokens: number;
	readonly systemPrompt: number;
	readonly toolDefinitions: number;
	readonly instructionFiles: number;
	readonly skillsList: number;
	readonly compactedHistory: number;
	readonly conversation: number;
}

const CONTEXT_SEGMENTS = [
	["systemPrompt", "System prompt", "#2458c6"],
	["toolDefinitions", "Tool definitions", "#0f8a5f"],
	["instructionFiles", "Instruction files", "#7a52c7"],
	["skillsList", "Skills list", "#c47c18"],
	["compactedHistory", "Compacted history", "#5e6472"],
	["conversation", "Conversation", "#1d7a9e"],
] as const;

export function renderContextRing<Msg>(
	h: Html.H<Msg>,
	ctx: ContextBreakdown,
	open: boolean,
	onToggle?: Msg,
) {
	const limit = Math.max(1, ctx.limitTokens);
	const pct = Math.min(100, Math.round((ctx.totalTokens / limit) * 100));
	let acc = 0;
	const stops = CONTEXT_SEGMENTS.map(([k, , c]) => {
		const s = acc;
		acc += Math.max(0, Math.min(100 - acc, (ctx[k] / limit) * 100));
		return `${c} ${s.toFixed(1)}% ${acc.toFixed(1)}%`;
	}).join(",");
	const sum = `${ctx.totalTokens.toLocaleString()} / ${limit.toLocaleString()}`;
	const bg = `radial-gradient(var(--mc-surface,#fff) 48%,transparent 50%),conic-gradient(${stops},var(--mc-line,#e5e5e7) ${acc.toFixed(1)}% 100%)`;
	return h.div.attr("data-slot", "context-ring-wrap").children(
		h.button
			.attrs({
				type: "button",
				"data-slot": "context-ring",
				"data-readonly": "true",
				"aria-label": `Context window ${pct}% used`,
				"aria-expanded": `${open}`,
				title: `${sum} tokens`,
			})
			.style({
				width: "20px",
				height: "20px",
				borderRadius: "50%",
				border: "none",
				padding: "0",
				background: bg,
			})
			.on("click", () => onToggle),
		open
			? h.div
					.attrs({
						"data-slot": "context-ring-popover",
						role: "region",
						"aria-label": "Context window breakdown",
					})
					.children(
						h.div.attr("data-slot", "context-ring-summary").children(`${sum} (${pct}%)`),
						...CONTEXT_SEGMENTS.map(([k, l, c]) =>
							h.div
								.key(k)
								.attrs({ "data-slot": "context-segment", "data-segment": k })
								.children(
									h.span.style({ borderLeft: `4px solid ${c}` }).children(l),
									h.span.children(ctx[k].toLocaleString()),
								),
						),
					)
			: null,
	);
}

export const RunningWorkTimerMount = Mount.make(
	"HudsonRunningWorkTimer",
	{ args: { active: Schema.Boolean } },
	(node: HTMLElement, args) =>
		Effect.gen(function* () {
			if (!args.active) return Component.noop;
			yield* Effect.gen(function* () {
				let seconds = 0;
				while (node.isConnected) {
					node.textContent = `${seconds}s`;
					yield* Effect.sleep(Duration.millis(1000));
					seconds += 1;
				}
			}).pipe(Effect.forkScoped);
			return Component.noop;
		}),
);
