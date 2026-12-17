import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { Citation } from "@hudson/shared/conversation";
import { Badge, Button, type ThemeMode } from "@hudson/ui";
import type * as Scope from "effect/Scope";
import { underscoreClose } from "./markdown-emphasis.ts";
import { isUndecidedLine, type LineSpan, scanLines } from "./markdown-lines.ts";
import {
	type HighlightedCode,
	highlightCodeSync,
	InlineMathMount,
	MarkdownCodeHighlightMount,
	MathBlockMount,
	type RenderedMath,
	setBoundedCache,
} from "./markdown-media.ts";
import { MermaidBlockMount, type RenderedMermaid } from "./markdown-mermaid.ts";
import { ParagraphTail } from "./markdown-tail.ts";

export type { HighlightedCode } from "./markdown-media.ts";

export const MAX_UNCLOSED_TAIL_CHARS = 20_000;
export const MAX_UNCLOSED_TAIL_BYTES = 65_536;

export type MarkdownBlockKind =
	| "heading"
	| "paragraph"
	| "code_fence"
	| "blockquote"
	| "list"
	| "table"
	| "thematic_break"
	| "math_block"
	| "mermaid_block"
	| "html_block";

export type TableAlignment = "left" | "center" | "right" | null;

export interface MarkdownLinkDef {
	readonly url: string;
	readonly title?: string | undefined;
}

export type MarkdownInline =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "code"; readonly value: string }
	| { readonly kind: "strong"; readonly children: readonly MarkdownInline[] }
	| { readonly kind: "em"; readonly children: readonly MarkdownInline[] }
	| { readonly kind: "del"; readonly children: readonly MarkdownInline[] }
	| {
			readonly kind: "link";
			readonly href: string;
			readonly title?: string | undefined;
			readonly children: readonly MarkdownInline[];
			readonly refLabel?: string | undefined;
	  }
	| {
			readonly kind: "image";
			readonly src: string;
			readonly alt: string;
			readonly title?: string | undefined;
	  }
	| { readonly kind: "math_inline"; readonly formula: string }
	| { readonly kind: "mention"; readonly handle: string }
	| { readonly kind: "citation"; readonly sourceId: string; readonly label: string };

export interface MarkdownListItem {
	readonly text: string;
	readonly inlines: readonly MarkdownInline[];
	readonly checked?: boolean | undefined;
	readonly sublists?: readonly MarkdownSubList[] | undefined;
}

export interface MarkdownSubList {
	readonly ordered: boolean;
	readonly start: number;
	readonly items: readonly MarkdownListItem[];
}

interface MarkdownBlockBase {
	readonly id: string;
	readonly kind: MarkdownBlockKind;
	readonly settled: boolean;
	readonly chunkIndex: number;
	readonly utf16Start: number;
	readonly utf16End: number;
	readonly raw: string;
	readonly revision: number;
	readonly referencedLabels: readonly string[];
}

export interface HeadingBlock extends MarkdownBlockBase {
	readonly kind: "heading";
	readonly level: 1 | 2 | 3 | 4 | 5 | 6;
	readonly text: string;
	readonly inlines: readonly MarkdownInline[];
}

export interface ParagraphBlock extends MarkdownBlockBase {
	readonly kind: "paragraph";
	readonly text: string;
	readonly inlines: readonly MarkdownInline[];
}

export interface CodeFenceBlock extends MarkdownBlockBase {
	readonly kind: "code_fence";
	readonly lang: string;
	readonly info: string;
	readonly code: string;
	readonly fenceChar: "`" | "~";
	readonly fenceLength: number;
	readonly closed: boolean;
}

export interface BlockquoteBlock extends MarkdownBlockBase {
	readonly kind: "blockquote";
	readonly text: string;
	readonly inlines: readonly MarkdownInline[];
}

export interface ListBlock extends MarkdownBlockBase {
	readonly kind: "list";
	readonly ordered: boolean;
	readonly start: number;
	readonly items: readonly MarkdownListItem[];
}

export interface TableBlock extends MarkdownBlockBase {
	readonly kind: "table";
	readonly headers: readonly string[];
	readonly headerInlines: readonly (readonly MarkdownInline[])[];
	readonly alignments: readonly TableAlignment[];
	readonly rows: readonly (readonly string[])[];
	readonly rowInlines: readonly (readonly (readonly MarkdownInline[])[])[];
}

export interface ThematicBreakBlock extends MarkdownBlockBase {
	readonly kind: "thematic_break";
}

export interface MathBlock extends MarkdownBlockBase {
	readonly kind: "math_block";
	readonly formula: string;
	readonly closed: boolean;
}

export interface MermaidBlock extends MarkdownBlockBase {
	readonly kind: "mermaid_block";
	readonly diagram: string;
	readonly closed: boolean;
}

export interface HtmlBlock extends MarkdownBlockBase {
	readonly kind: "html_block";
	readonly html: string;
	readonly sanitizedHtml: string;
}

export type MarkdownBlock =
	| HeadingBlock
	| ParagraphBlock
	| CodeFenceBlock
	| BlockquoteBlock
	| ListBlock
	| TableBlock
	| ThematicBreakBlock
	| MathBlock
	| MermaidBlock
	| HtmlBlock;

export interface IncrementalMarkdownOptions {
	readonly maxTailChars?: number | undefined;
	readonly maxTailBytes?: number | undefined;
}

export interface IncrementalMarkdownSnapshot {
	readonly settled: readonly MarkdownBlock[];
	readonly tail: MarkdownBlock | null;
	readonly blocks: readonly MarkdownBlock[];
	readonly length: number;
	readonly revision: number;
	readonly finalized: boolean;
}

interface OpenFenceContinuation {
	readonly kind: "code_fence" | "mermaid_block";
	readonly lang: string;
	readonly info: string;
	readonly fenceChar: "`" | "~";
	readonly fenceLength: number;
	readonly chunkIndex: number;
}

interface OpenMathContinuation {
	readonly kind: "math_block";
	readonly chunkIndex: number;
}

interface OpenParagraphContinuation {
	readonly kind: "paragraph" | "blockquote" | "html_block";
	readonly chunkIndex: number;
}

type OpenContinuation =
	| OpenFenceContinuation
	| OpenMathContinuation
	| OpenParagraphContinuation
	| null;

export function utf8ByteLengthRange(text: string, start: number, end: number): number {
	const safeStart = Math.max(0, start);
	const safeEnd = Math.min(text.length, end);
	let bytes = 0;
	let i = safeStart;
	while (i < safeEnd) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
			i += 1;
		} else if (code < 0x800) {
			bytes += 2;
			i += 1;
		} else if (isHighSurrogate(code) && i + 1 < safeEnd && isLowSurrogate(text.charCodeAt(i + 1))) {
			bytes += 4;
			i += 2;
		} else {
			bytes += 3;
			i += 1;
		}
	}
	return bytes;
}

export function utf8ByteLength(text: string): number {
	return utf8ByteLengthRange(text, 0, text.length);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function clampSplitByBytes(text: string, maxChars: number, maxBytes: number): number {
	if (text.length === 0) return 0;
	const charLimit = Math.min(text.length, Math.max(1, maxChars));
	let bytes = 0;
	let pos = 0;
	while (pos < charLimit) {
		const code = text.charCodeAt(pos);
		let step = 1;
		let charBytes = 3;
		if (code < 0x80) {
			charBytes = 1;
		} else if (code < 0x800) {
			charBytes = 2;
		} else if (
			isHighSurrogate(code) &&
			pos + 1 < text.length &&
			isLowSurrogate(text.charCodeAt(pos + 1))
		) {
			if (pos + 2 > charLimit) {
				break;
			}
			step = 2;
			charBytes = 4;
		}
		if (bytes + charBytes > maxBytes) {
			break;
		}
		bytes += charBytes;
		pos += step;
	}
	if (pos === 0) {
		if (
			text.length >= 2 &&
			isHighSurrogate(text.charCodeAt(0)) &&
			isLowSurrogate(text.charCodeAt(1))
		) {
			return 2;
		}
		return 1;
	}
	return pos;
}

function findEnclosingInlineStart(text: string, offset: number): number {
	if (offset <= 0 || offset >= text.length) return -1;
	let i = 0;
	let cachedCloseBracket = -2;
	while (i < offset) {
		const ch = text[i] ?? "";
		const next = text[i + 1] ?? "";
		if (ch === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (ch === "`") {
			let tickLen = 1;
			while (text[i + tickLen] === "`") tickLen += 1;
			const closeIdx = text.indexOf("`".repeat(tickLen), i + tickLen);
			if (closeIdx === -1 || closeIdx + tickLen > offset) {
				return i;
			}
			i = closeIdx + tickLen;
			continue;
		}
		if ((ch === "!" && next === "[") || ch === "[") {
			const bracketStart = ch === "!" ? i + 1 : i;
			if (cachedCloseBracket !== -1 && cachedCloseBracket <= bracketStart) {
				cachedCloseBracket = text.indexOf("]", bracketStart + 1);
			}
			const labelEnd = cachedCloseBracket;
			if (labelEnd === -1 || labelEnd >= offset - 1) {
				return i;
			}
			const afterBracket = text[labelEnd + 1] ?? "";
			if (afterBracket === "(") {
				const urlEnd = text.indexOf(")", labelEnd + 2);
				if (urlEnd === -1 || urlEnd + 1 > offset) {
					return i;
				}
				i = urlEnd + 1;
				continue;
			}
			if (afterBracket === "[") {
				const refEnd = text.indexOf("]", labelEnd + 2);
				if (refEnd === -1 || refEnd + 1 > offset) {
					return i;
				}
				i = refEnd + 1;
				continue;
			}
		}
		if (ch === "$" && next !== "$" && next !== " " && next !== "") {
			const closeIdx = text.indexOf("$", i + 1);
			if (closeIdx !== -1 && closeIdx + 1 <= offset) {
				i = closeIdx + 1;
				continue;
			}
			if (closeIdx !== -1 && closeIdx + 1 > offset) {
				return i;
			}
		}
		if (ch === "_") {
			const width = next === "_" ? 2 : 1;
			const end = underscoreClose(text, i, width);
			if (end !== -1) {
				if (end + width > offset) return i;
				i = end + width;
				continue;
			}
		}
		if ((ch === "*" && next === "*") || (ch === "~" && next === "~")) {
			const marker = ch + next;
			const closeIdx = text.indexOf(marker, i + 2);
			if (closeIdx !== -1 && closeIdx + 2 <= offset) {
				i = closeIdx + 2;
				continue;
			}
			if (closeIdx === -1 || closeIdx + 2 > offset) {
				return i;
			}
		}
		i += 1;
	}
	return -1;
}

function findSafeSplitOffset(
	text: string,
	maxChars: number,
	maxBytes: number,
	preserveInline = false,
): number {
	if (text.length === 0) return 0;
	const limit = clampSplitByBytes(text, maxChars, maxBytes);
	const minBreak = Math.max(1, Math.floor(limit * 0.6));
	let candidate = limit;
	const lastNewline = text.lastIndexOf("\n", limit - 1);
	if (lastNewline >= minBreak) {
		candidate = lastNewline + 1;
	} else {
		const lastSpace = text.lastIndexOf(" ", limit - 1);
		if (lastSpace >= minBreak) {
			candidate = lastSpace + 1;
		}
	}
	if (preserveInline && candidate < text.length) {
		const inlineStart = findEnclosingInlineStart(text, candidate);
		if (inlineStart > 0) {
			candidate = inlineStart;
		}
	}
	if (
		candidate > 1 &&
		candidate < text.length &&
		isHighSurrogate(text.charCodeAt(candidate - 1)) &&
		isLowSurrogate(text.charCodeAt(candidate))
	) {
		candidate -= 1;
	}
	return Math.min(text.length, Math.max(1, candidate));
}

const SAFE_URL_SCHEME_RE = /^(?:https?:|mailto:|tel:|#|\/|\.\/|\.\.\/)/i;
const DANGEROUS_URL_SCHEME_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html|file):/i;

function stripControlAndSpace(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		if (value.charCodeAt(i) > 0x20) {
			out += value[i] ?? "";
		}
	}
	return out;
}

export function sanitizeMarkdownUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (trimmed.length === 0) return "";
	const normalized = stripControlAndSpace(trimmed);
	if (DANGEROUS_URL_SCHEME_RE.test(normalized)) {
		return "";
	}
	if (SAFE_URL_SCHEME_RE.test(trimmed)) {
		return trimmed;
	}
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized)) {
		return "";
	}
	return trimmed;
}

const FORBIDDEN_CONTAINER_TAGS_RE =
	/<\s*(script|style|iframe|object|embed|applet|noscript|template|form)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const FORBIDDEN_VOID_OR_UNCLOSED_TAGS_RE =
	/<\s*\/?\s*(script|style|iframe|object|embed|applet|base|meta|link|form|input|button|textarea|select|noscript|template)\b[^>]*>/gi;
const INLINE_EVENT_ATTR_RE = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const SRCDOC_ATTR_RE = /\s+srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const DANGEROUS_URI_ATTR_RE =
	/\s+(href|src|xlink:href|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*)/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

export function sanitizeHtmlSync(rawHtml: string): string {
	if (rawHtml.length === 0) return "";
	let out = rawHtml;
	let previous = "";
	let iterations = 0;
	while (out !== previous && iterations < 5) {
		previous = out;
		iterations += 1;
		out = out.replace(HTML_COMMENT_RE, "");
		out = out.replace(FORBIDDEN_CONTAINER_TAGS_RE, "");
		out = out.replace(FORBIDDEN_VOID_OR_UNCLOSED_TAGS_RE, "");
		out = out.replace(INLINE_EVENT_ATTR_RE, "");
		out = out.replace(SRCDOC_ATTR_RE, "");
		out = out.replace(DANGEROUS_URI_ATTR_RE, "");
	}
	return out.trim();
}

export function normalizeLinkLabel(label: string): string {
	return label.trim().replace(/\s+/g, " ").toLowerCase();
}

const LINK_DEF_LINE_RE =
	/^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>\s]+)>|(\S+))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*$/;

function tryParseLinkDefLine(
	line: string,
): { readonly label: string; readonly def: MarkdownLinkDef } | null {
	const match = LINK_DEF_LINE_RE.exec(line);
	if (match === null) return null;
	const rawLabel = match[1];
	const rawUrl = match[2] ?? match[3];
	if (rawLabel === undefined || rawUrl === undefined) return null;
	const safeUrl = sanitizeMarkdownUrl(rawUrl);
	const title = match[4] ?? match[5] ?? match[6];
	return {
		label: normalizeLinkLabel(rawLabel),
		def: {
			url: safeUrl,
			title,
		},
	};
}

export function parseInlineMarkdown(
	text: string,
	linkDefs?: ReadonlyMap<string, MarkdownLinkDef>,
	referencedOut?: Set<string>,
): readonly MarkdownInline[] {
	const result: MarkdownInline[] = [];
	let i = 0;
	let plainBuf = "";
	let delimSlots: Int32Array | undefined;
	let backtickCache: Map<number, { from: number; index: number }> | undefined;

	const findDelim = (slotIdx: number, needle: string, from: number): number => {
		delimSlots ??= new Int32Array(22).fill(-1);
		const base = slotIdx * 2;
		const cachedFrom = delimSlots[base] ?? -1;
		const cachedIndex = delimSlots[base + 1] ?? -1;
		if (cachedFrom !== -1 && from >= cachedFrom && (cachedIndex === -1 || cachedIndex >= from)) {
			return cachedIndex;
		}
		const found = text.indexOf(needle, from);
		if (cachedFrom === -1 || from >= cachedFrom) {
			delimSlots[base] = from;
			delimSlots[base + 1] = found;
		}
		return found;
	};

	const findBacktickClose = (tickLen: number, from: number): number => {
		if (tickLen === 1) return findDelim(0, "`", from);
		if (tickLen === 2) return findDelim(1, "``", from);
		if (from + tickLen > text.length || findDelim(1, "``", from) === -1) return -1;
		backtickCache ??= new Map();
		const cached = backtickCache.get(tickLen);
		if (cached && from >= cached.from && (cached.index === -1 || cached.index >= from)) {
			return cached.index;
		}
		const found = text.indexOf("`".repeat(tickLen), from);
		if (!cached || from >= cached.from) {
			if (!cached && backtickCache.size >= 64) {
				const oldest = backtickCache.keys().next().value;
				if (oldest !== undefined) backtickCache.delete(oldest);
			}
			backtickCache.set(tickLen, { from, index: found });
		}
		return found;
	};

	const flushPlain = () => {
		if (plainBuf.length > 0) {
			result.push({ kind: "text", value: plainBuf });
			plainBuf = "";
		}
	};

	while (i < text.length) {
		const ch = text[i] ?? "";
		const next = text[i + 1] ?? "";

		if (ch === "\\" && i + 1 < text.length) {
			plainBuf += next;
			i += 2;
			continue;
		}

		if (ch === "`") {
			let tickLen = 1;
			while (text[i + tickLen] === "`") tickLen += 1;
			const closeIdx = findBacktickClose(tickLen, i + tickLen);
			if (closeIdx !== -1) {
				flushPlain();
				const code = text.slice(i + tickLen, closeIdx).replace(/\r\n?|\n/gu, " ");
				const padded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/u.test(code);
				result.push({ kind: "code", value: padded ? code.slice(1, -1) : code });
				i = closeIdx + tickLen;
				continue;
			}
			if (findDelim(0, "`", i + tickLen) === -1) {
				plainBuf += "`".repeat(tickLen);
				i += tickLen;
				continue;
			}
		}

		if (ch === "$" && next !== "$" && next !== " " && next !== "") {
			const closeIdx = findDelim(2, "$", i + 1);
			if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
				flushPlain();
				result.push({ kind: "math_inline", formula: text.slice(i + 1, closeIdx) });
				i = closeIdx + 1;
				continue;
			}
		}

		if (ch === "!" && next === "[") {
			const altEnd = findDelim(3, "]", i + 2);
			if (altEnd !== -1 && text[altEnd + 1] === "(") {
				const urlEnd = findDelim(4, ")", altEnd + 2);
				if (urlEnd !== -1) {
					const alt = text.slice(i + 2, altEnd);
					const rawTarget = text.slice(altEnd + 2, urlEnd).trim();
					const safeSrc = sanitizeMarkdownUrl(rawTarget);
					if (safeSrc.length > 0) {
						flushPlain();
						result.push({ kind: "image", src: safeSrc, alt });
						i = urlEnd + 1;
						continue;
					}
				}
			}
		}

		if (ch === "[") {
			const labelEnd = findDelim(3, "]", i + 1);
			if (labelEnd !== -1) {
				const labelText = text.slice(i + 1, labelEnd);
				if (text[labelEnd + 1] === "(") {
					const urlEnd = findDelim(4, ")", labelEnd + 2);
					if (urlEnd !== -1) {
						const rawTarget = text.slice(labelEnd + 2, urlEnd).trim();
						const titleMatch = /^(\S+)\s+["']([^"']*)["']$/.exec(rawTarget);
						const rawHref = titleMatch?.[1] ?? rawTarget;
						const title = titleMatch?.[2];
						const safeHref = sanitizeMarkdownUrl(rawHref);
						flushPlain();
						if (safeHref.length > 0) {
							result.push({
								kind: "link",
								href: safeHref,
								title,
								children: parseInlineMarkdown(labelText, linkDefs, referencedOut),
							});
						} else {
							result.push({ kind: "text", value: labelText });
						}
						i = urlEnd + 1;
						continue;
					}
				} else if (text[labelEnd + 1] === "[") {
					const refEnd = findDelim(5, "]", labelEnd + 2);
					if (refEnd !== -1) {
						const rawRef = text.slice(labelEnd + 2, refEnd);
						const refKey = normalizeLinkLabel(rawRef.length > 0 ? rawRef : labelText);
						referencedOut?.add(refKey);
						const def = linkDefs?.get(refKey);
						if (def !== undefined && def.url.length > 0) {
							flushPlain();
							result.push({
								kind: "link",
								href: def.url,
								title: def.title,
								refLabel: refKey,
								children: parseInlineMarkdown(labelText, linkDefs, referencedOut),
							});
							i = refEnd + 1;
							continue;
						}
					}
				}
			}
		}

		if (ch === "_" || ch === "*" || (ch === "~" && next === "~")) {
			const width = next === ch ? 2 : 1;
			const close =
				ch === "_"
					? underscoreClose(text, i, width)
					: width === 2
						? findDelim(ch === "~" ? 8 : 6, ch + next, i + 2)
						: next === " "
							? -1
							: findDelim(9, ch, i + 1);
			if (close > i + width && (width === 2 || text[close - 1] !== " ")) {
				flushPlain();
				result.push({
					kind: ch === "~" ? "del" : width === 2 ? "strong" : "em",
					children: parseInlineMarkdown(text.slice(i + width, close), linkDefs, referencedOut),
				});
				i = close + width;
				continue;
			}
		}

		if (ch === "@" && (i === 0 || /\s|\(/.test(text[i - 1] ?? "")) && /[a-zA-Z0-9_-]/.test(next)) {
			let end = i + 1;
			while (end < text.length && /[a-zA-Z0-9_.-]/.test(text[end] ?? "")) {
				end += 1;
			}
			const handle = text.slice(i + 1, end);
			if (handle.length > 0) {
				flushPlain();
				result.push({ kind: "mention", handle });
				i = end;
				continue;
			}
		}

		plainBuf += ch;
		i += 1;
	}

	flushPlain();
	return result;
}

const HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const THEMATIC_BREAK_RE = /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^\s{0,3}(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const NESTED_LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const HTML_BLOCK_START_RE = /^\s{0,3}<(?:\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s|>|\/)|!--|!DOCTYPE)/;

function splitTableCells(line: string): readonly string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
	return trimmed.split("|").map((cell) => cell.trim());
}

function parseTableAlignments(line: string): readonly TableAlignment[] {
	return splitTableCells(line).map((cell) => {
		const left = cell.startsWith(":");
		const right = cell.endsWith(":");
		if (left && right) return "center";
		if (left) return "left";
		if (right) return "right";
		return null;
	});
}

function isFenceClosingLine(line: string, fenceChar: "`" | "~", fenceLength: number): boolean {
	let i = 0;
	while (i < line.length && line[i] === " " && i < 3) {
		i += 1;
	}
	let count = 0;
	while (i < line.length && line[i] === fenceChar) {
		count += 1;
		i += 1;
	}
	if (count < fenceLength) return false;
	while (i < line.length) {
		const ch = line[i];
		if (ch !== " " && ch !== "\t") return false;
		i += 1;
	}
	return true;
}

function isPotentialFenceClosingLine(line: string, fenceChar: "`" | "~"): boolean {
	let i = 0;
	while (i < line.length && line[i] === " " && i < 3) {
		i += 1;
	}
	let count = 0;
	while (i < line.length && line[i] === fenceChar) {
		count += 1;
		i += 1;
	}
	if (count === 0) {
		return i === line.length && line.length > 0;
	}
	while (i < line.length) {
		const ch = line[i];
		if (ch !== " " && ch !== "\t") return false;
		i += 1;
	}
	return true;
}

function isNewBlockStart(lines: readonly LineSpan[], index: number, isFinal: boolean): boolean {
	const current = lines[index];
	if (current === undefined || isUndecidedLine(current, isFinal)) return false;
	const text = current.text;
	if (text.trim().length === 0) return true;
	if (HEADING_RE.test(text)) return true;
	if (THEMATIC_BREAK_RE.test(text)) return true;
	if (FENCE_OPEN_RE.test(text)) return true;
	if (text.trim() === "$$") return true;
	if (BLOCKQUOTE_RE.test(text)) return true;
	if (LIST_ITEM_RE.test(text)) return true;
	if (HTML_BLOCK_START_RE.test(text)) return true;
	const next = lines[index + 1];
	if (
		next !== undefined &&
		!isUndecidedLine(next, isFinal) &&
		text.includes("|") &&
		TABLE_SEP_RE.test(next.text)
	) {
		return true;
	}
	return false;
}

function buildBlockFromRaw(
	raw: string,
	utf16Start: number,
	utf16End: number,
	settled: boolean,
	chunkIndex: number,
	id: string,
	revision: number,
	linkDefs: ReadonlyMap<string, MarkdownLinkDef>,
	forcedKind?: "paragraph" | "blockquote" | "html_block",
): MarkdownBlock {
	const refs = new Set<string>();
	const base = {
		id,
		settled,
		chunkIndex,
		utf16Start,
		utf16End,
		raw,
		revision,
	};

	if (forcedKind === "paragraph") {
		const text = raw.trimEnd();
		const inlines = parseInlineMarkdown(text, linkDefs, refs);
		return {
			...base,
			kind: "paragraph",
			text,
			inlines,
			referencedLabels: Array.from(refs),
		};
	}

	if (forcedKind === "blockquote") {
		const text = raw
			.split(/\r?\n/)
			.map((line) => {
				const m = BLOCKQUOTE_RE.exec(line);
				return m !== null ? (m[1] ?? "") : line;
			})
			.join("\n")
			.trimEnd();
		const inlines = parseInlineMarkdown(text, linkDefs, refs);
		return {
			...base,
			kind: "blockquote",
			text,
			inlines,
			referencedLabels: Array.from(refs),
		};
	}

	if (forcedKind === "html_block") {
		return {
			...base,
			kind: "html_block",
			html: raw,
			sanitizedHtml: sanitizeHtmlSync(raw),
			referencedLabels: [],
		};
	}

	const firstLine = (raw.split(/\r?\n/, 1)[0] ?? "").trimEnd();
	const headingMatch = HEADING_RE.exec(firstLine);
	if (headingMatch !== null && !raw.trimEnd().includes("\n")) {
		const hashes = headingMatch[1] ?? "#";
		const level = Math.min(6, Math.max(1, hashes.length)) as 1 | 2 | 3 | 4 | 5 | 6;
		const text = (headingMatch[2] ?? "").trim();
		const inlines = parseInlineMarkdown(text, linkDefs, refs);
		return {
			...base,
			kind: "heading",
			level,
			text,
			inlines,
			referencedLabels: Array.from(refs),
		};
	}

	if (THEMATIC_BREAK_RE.test(firstLine) && !raw.trimEnd().includes("\n")) {
		return {
			...base,
			kind: "thematic_break",
			referencedLabels: [],
		};
	}

	const text = raw.trimEnd();
	const inlines = parseInlineMarkdown(text, linkDefs, refs);
	return {
		...base,
		kind: "paragraph",
		text,
		inlines,
		referencedLabels: Array.from(refs),
	};
}

function leadingSpaces(line: string): number {
	let count = 0;
	for (const ch of line) {
		if (ch === " ") count += 1;
		else if (ch === "\t") count += 4 - (count % 4);
		else break;
	}
	return count;
}

interface FlatListItem {
	readonly indent: number;
	readonly ordered: boolean;
	readonly number: number;
	readonly text: string;
	readonly checked?: boolean | undefined;
}

function flattenListLines(lines: readonly string[]): FlatListItem[] {
	const flat: FlatListItem[] = [];
	for (const line of lines) {
		const match = NESTED_LIST_ITEM_RE.exec(line);
		if (match !== null) {
			const body = match[4] ?? "";
			const task = TASK_ITEM_RE.exec(body);
			flat.push({
				indent: leadingSpaces(match[1] ?? ""),
				ordered: match[3] !== undefined,
				number: Number.parseInt(match[3] ?? "1", 10),
				text: task !== null ? (task[2] ?? "") : body,
				...(task !== null ? { checked: (task[1] ?? " ").toLowerCase() === "x" } : {}),
			});
			continue;
		}
		const prev = flat[flat.length - 1];
		if (prev !== undefined)
			flat[flat.length - 1] = { ...prev, text: `${prev.text}\n${line.trim()}` };
	}
	return flat;
}

function nestListItems(
	flat: readonly FlatListItem[],
	from: number,
	linkDefs: ReadonlyMap<string, MarkdownLinkDef>,
	refs: Set<string>,
): { readonly list: MarkdownSubList; readonly next: number } {
	const head = flat[from];
	const indent = head?.indent ?? 0;
	const ordered = head?.ordered ?? false;
	const items: MarkdownListItem[] = [];
	let i = from;
	while (i < flat.length) {
		const entry = flat[i];
		if (entry === undefined || entry.indent < indent) break;
		const prev = items[items.length - 1];
		if (entry.indent > indent && prev !== undefined) {
			const child = nestListItems(flat, i, linkDefs, refs);
			items[items.length - 1] = { ...prev, sublists: [...(prev.sublists ?? []), child.list] };
			i = child.next;
			continue;
		}
		if (items.length > 0 && entry.ordered !== ordered) break;
		items.push({
			text: entry.text,
			inlines: parseInlineMarkdown(entry.text, linkDefs, refs),
			...(entry.checked !== undefined ? { checked: entry.checked } : {}),
		});
		i += 1;
	}
	return { list: { ordered, start: head?.number ?? 1, items }, next: i };
}

function buildListItems(
	lines: readonly string[],
	linkDefs: ReadonlyMap<string, MarkdownLinkDef>,
	refs: Set<string>,
): MarkdownListItem[] {
	const flat = flattenListLines(lines);
	const items: MarkdownListItem[] = [];
	let i = 0;
	while (i < flat.length) {
		const { list, next } = nestListItems(flat, i, linkDefs, refs);
		items.push(...list.items);
		i = Math.max(next, i + 1);
	}
	return items;
}

export class IncrementalMarkdownParser {
	private readonly maxTailChars: number;
	private readonly maxTailBytes: number;
	private source = "";
	private settledOffset = 0;
	private tailUtf8Bytes = 0;
	private revision = 0;
	private finalized = false;
	private streamed = false;
	private nextBlockSeq = 0;
	private settledBlocks: MarkdownBlock[] = [];
	private tailBlock: MarkdownBlock | null = null;
	private paragraphTail: ParagraphTail | null = null;
	private openContinuation: OpenContinuation = null;
	private readonly linkDefs = new Map<string, MarkdownLinkDef>();
	private lastSnapshot: IncrementalMarkdownSnapshot | null = null;
	private lastSnapshotRevision = -1;

	constructor(options: IncrementalMarkdownOptions = {}) {
		this.maxTailChars = Math.max(256, options.maxTailChars ?? MAX_UNCLOSED_TAIL_CHARS);
		this.maxTailBytes = Math.max(512, options.maxTailBytes ?? MAX_UNCLOSED_TAIL_BYTES);
	}

	private nextId(kind: MarkdownBlockKind, chunkIndex: number): string {
		this.nextBlockSeq += 1;
		return `md-${kind}-${this.nextBlockSeq}-c${chunkIndex}`;
	}

	private advanceSettledOffset(nextOffset: number): void {
		const clamped = Math.max(this.settledOffset, Math.min(this.source.length, nextOffset));
		if (clamped > this.settledOffset) {
			this.tailUtf8Bytes = Math.max(
				0,
				this.tailUtf8Bytes - utf8ByteLengthRange(this.source, this.settledOffset, clamped),
			);
			this.settledOffset = clamped;
		}
	}

	private setTailBlock(block: MarkdownBlock | null): void {
		this.tailBlock = block;
		this.paragraphTail = null;
	}

	private tailExceedsLimit(): boolean {
		return (
			this.source.length - this.settledOffset > this.maxTailChars ||
			this.tailUtf8Bytes > this.maxTailBytes
		);
	}

	private tryFastAppendToTail(delta: string): boolean {
		const tail = this.tailBlock;
		if (tail === null) return false;
		if (delta.indexOf("\n") !== -1 || delta.indexOf("\r") !== -1) return false;
		if (this.tailExceedsLimit()) return false;

		if (tail.kind === "paragraph") {
			this.paragraphTail ??= ParagraphTail.open(tail, this.linkDefs, parseInlineMarkdown);
			if (!this.paragraphTail) return false;
			this.tailBlock = this.paragraphTail.append(delta, this.revision);
			return true;
		}

		const prevEnd = this.source.length - delta.length;
		if (prevEnd > tail.utf16Start && tail.raw.endsWith("\r")) {
			return false;
		}

		if (tail.kind === "code_fence" || tail.kind === "mermaid_block") {
			if (tail.closed) return false;
			if (this.openContinuation === null) {
				const headerNl = this.source.indexOf("\n", tail.utf16Start);
				if (headerNl === -1 || headerNl >= prevEnd) {
					return false;
				}
			}

			if (tail.kind === "code_fence") {
				this.tailBlock = {
					...tail,
					utf16End: this.source.length,
					raw: tail.raw + delta,
					code: tail.code + delta,
					revision: this.revision,
				};
			} else {
				this.tailBlock = {
					...tail,
					utf16End: this.source.length,
					raw: tail.raw + delta,
					diagram: tail.diagram + delta,
					revision: this.revision,
				};
			}
			return true;
		}

		return false;
	}

	public append(delta: string): IncrementalMarkdownSnapshot {
		if (delta.length === 0) {
			return this.snapshot();
		}
		const prevLen = this.source.length;
		this.streamed = prevLen !== 0;
		const splitSurrogatePair =
			prevLen > this.settledOffset &&
			isLowSurrogate(delta.charCodeAt(0)) &&
			isHighSurrogate(this.source.charCodeAt(prevLen - 1));
		this.finalized = false;
		this.source += delta;
		this.tailUtf8Bytes +=
			utf8ByteLengthRange(delta, 0, delta.length) - (splitSurrogatePair ? 2 : 0);
		this.revision += 1;
		if (this.tryFastAppendToTail(delta)) {
			return this.snapshot();
		}
		this.parseFromSettledOffset(false);
		return this.snapshot();
	}

	public update(fullText: string): IncrementalMarkdownSnapshot {
		if (fullText === this.source) {
			return this.snapshot();
		}
		if (fullText.startsWith(this.source)) {
			return this.append(fullText.slice(this.source.length));
		}
		this.reset();
		return this.append(fullText);
	}

	public finalize(): IncrementalMarkdownSnapshot {
		if (this.finalized) {
			return this.snapshot();
		}
		this.finalized = true;
		this.revision += 1;
		this.parseFromSettledOffset(true);
		if (this.streamed) this.referenceParseSplitRuns();
		return this.snapshot();
	}

	// invariant(05 §2.3): a tail split under the B4 bound commits its cut before later text arrives, so at completion every split run is reparsed as one-shot would see it, from the run head until both parses close a block at the same offset
	private referenceParseSplitRuns(): void {
		let blocks = this.settledBlocks;
		let index = 0;
		let replaced = false;
		while (index < blocks.length) {
			const next = blocks[index + 1];
			if (next === undefined || next.chunkIndex === 0) {
				index += 1;
				continue;
			}
			let head = index;
			while (head > 0 && (blocks[head]?.chunkIndex ?? 0) > 0) head -= 1;
			let runLast = index + 1;
			while ((blocks[runLast + 1]?.chunkIndex ?? 0) > 0) runLast += 1;
			const boundaries = new Map<number, number>();
			for (let k = runLast; k < blocks.length; k += 1) {
				const block = blocks[k];
				const after = blocks[k + 1];
				if (block !== undefined && (after === undefined || after.chunkIndex === 0)) {
					boundaries.set(block.utf16End, k);
				}
			}
			const runStart = blocks[head]?.utf16Start ?? 0;
			const reference = new IncrementalMarkdownParser({
				maxTailChars: this.maxTailChars,
				maxTailBytes: this.maxTailBytes,
			});
			reference.source = this.source;
			reference.settledOffset = runStart;
			reference.tailUtf8Bytes = utf8ByteLengthRange(this.source, runStart, this.source.length);
			reference.revision = this.revision;
			for (const [label, def] of this.linkDefs) reference.linkDefs.set(label, def);
			let resyncIndex = blocks.length - 1;
			let resynced = false;
			const resyncAt = (offset: number): boolean => {
				const k = offset > runStart ? boundaries.get(offset) : undefined;
				if (k === undefined) return false;
				resyncIndex = k;
				resynced = true;
				return true;
			};
			reference.parseFromSettledOffset(false, resyncAt);
			if (!resynced && reference.settledOffset < this.source.length) {
				reference.parseFromSettledOffset(true, resyncAt);
			}
			const fresh = reference.settledBlocks.map((block) => ({
				...block,
				id: this.nextId(block.kind, block.chunkIndex),
				revision: this.revision,
			}));
			blocks = [...blocks.slice(0, head), ...fresh, ...blocks.slice(resyncIndex + 1)];
			replaced = true;
			index = head + Math.max(1, fresh.length);
		}
		if (replaced) this.settledBlocks = blocks;
	}

	public reset(): void {
		this.source = "";
		this.streamed = false;
		this.settledOffset = 0;
		this.tailUtf8Bytes = 0;
		this.revision += 1;
		this.finalized = false;
		this.nextBlockSeq = 0;
		this.settledBlocks = [];
		this.setTailBlock(null);
		this.lastSnapshot = null;
		this.lastSnapshotRevision = -1;
		this.openContinuation = null;
		this.linkDefs.clear();
	}

	public snapshot(): IncrementalMarkdownSnapshot {
		if (this.lastSnapshot !== null && this.lastSnapshotRevision === this.revision) {
			return this.lastSnapshot;
		}
		const settled = this.settledBlocks;
		const tail = this.tailBlock;
		let materialized: readonly MarkdownBlock[] | undefined;
		const snap: IncrementalMarkdownSnapshot = {
			settled,
			tail,
			get blocks() {
				if (tail === null) return settled;
				if (materialized === undefined) {
					materialized = [...settled, tail];
				}
				return materialized;
			},
			length: this.source.length,
			revision: this.revision,
			finalized: this.finalized,
		};
		this.lastSnapshot = snap;
		this.lastSnapshotRevision = this.revision;
		return snap;
	}

	private invalidateDependents(definedLabels: ReadonlySet<string>): void {
		if (definedLabels.size === 0 || this.settledBlocks.length === 0) return;
		let nextSettled: MarkdownBlock[] | null = null;
		for (let i = 0; i < this.settledBlocks.length; i += 1) {
			const block = this.settledBlocks[i];
			if (block === undefined || block.referencedLabels.length === 0) continue;
			const affected = block.referencedLabels.some((label) => definedLabels.has(label));
			if (!affected) continue;
			if (nextSettled === null) {
				nextSettled = [...this.settledBlocks];
			}
			if (block.kind === "paragraph" || block.kind === "heading" || block.kind === "blockquote") {
				const refs = new Set<string>();
				const inlines = parseInlineMarkdown(block.text, this.linkDefs, refs);
				nextSettled[i] = {
					...block,
					inlines,
					revision: this.revision,
					referencedLabels: Array.from(refs),
				};
			} else if (block.kind === "list") {
				const refs = new Set<string>();
				const items = block.items.map((item) => ({
					...item,
					inlines: parseInlineMarkdown(item.text, this.linkDefs, refs),
				}));
				nextSettled[i] = {
					...block,
					items,
					revision: this.revision,
					referencedLabels: Array.from(refs),
				};
			} else if (block.kind === "table") {
				const refs = new Set<string>();
				const headerInlines = block.headers.map((cell) =>
					parseInlineMarkdown(cell, this.linkDefs, refs),
				);
				const rowInlines = block.rows.map((row) =>
					row.map((cell) => parseInlineMarkdown(cell, this.linkDefs, refs)),
				);
				nextSettled[i] = {
					...block,
					headerInlines,
					rowInlines,
					revision: this.revision,
					referencedLabels: Array.from(refs),
				};
			}
		}
		if (nextSettled !== null) {
			this.settledBlocks = nextSettled;
		}
	}

	private pushSettled(block: MarkdownBlock): void {
		if (this.lastSnapshot?.settled === this.settledBlocks)
			this.settledBlocks = this.settledBlocks.slice();
		this.settledBlocks.push(block);
	}

	private exceedsTailLimit(startOffset: number, endOffset: number): boolean {
		const charLen = endOffset - startOffset;
		if (charLen > this.maxTailChars) return true;
		if (startOffset === this.settledOffset && endOffset === this.source.length) {
			return this.tailUtf8Bytes > this.maxTailBytes;
		}
		if (charLen * 4 <= this.maxTailBytes) return false;
		return utf8ByteLengthRange(this.source, startOffset, endOffset) > this.maxTailBytes;
	}

	private parseFromSettledOffset(isFinal: boolean, resyncAt?: (offset: number) => boolean): void {
		const newlyDefinedLabels = new Set<string>();
		this.setTailBlock(null);
		const lines = scanLines(this.source, this.settledOffset);
		let lineIdx = 0;

		while (this.settledOffset < this.source.length) {
			if (
				resyncAt !== undefined &&
				this.openContinuation === null &&
				resyncAt(this.settledOffset)
			) {
				break;
			}
			while ((lines[lineIdx]?.end ?? Infinity) <= this.settledOffset) lineIdx++;
			if (this.openContinuation !== null) {
				if (!this.advanceContinuation(isFinal, lines, lineIdx)) break;
				continue;
			}

			while (lineIdx < lines.length && (lines[lineIdx]?.text.trim().length ?? 0) === 0) {
				const emptyLine = lines[lineIdx];
				if (emptyLine === undefined || isUndecidedLine(emptyLine, isFinal)) break;
				this.advanceSettledOffset(emptyLine.end);
				lineIdx += 1;
			}
			if (lineIdx >= lines.length) break;

			const first = lines[lineIdx];
			if (first === undefined || first.text.trim().length === 0) break;

			const defParsed = tryParseLinkDefLine(first.text);
			if (defParsed !== null && (first.hasNewline || isFinal)) {
				this.linkDefs.set(defParsed.label, defParsed.def);
				newlyDefinedLabels.add(defParsed.label);
				this.advanceSettledOffset(first.end);
				continue;
			}

			if (HEADING_RE.test(first.text)) {
				const settled = first.hasNewline || isFinal;
				const raw = this.source.slice(first.start, first.end);
				const block = buildBlockFromRaw(
					raw,
					first.start,
					first.end,
					settled,
					0,
					this.nextId("heading", 0),
					this.revision,
					this.linkDefs,
				);
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(first.end);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			if (THEMATIC_BREAK_RE.test(first.text)) {
				const settled = first.hasNewline || isFinal;
				const raw = this.source.slice(first.start, first.end);
				const block = buildBlockFromRaw(
					raw,
					first.start,
					first.end,
					settled,
					0,
					this.nextId("thematic_break", 0),
					this.revision,
					this.linkDefs,
				);
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(first.end);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			const fenceMatch = FENCE_OPEN_RE.exec(first.text);
			if (fenceMatch !== null) {
				const marker = fenceMatch[1] ?? "```";
				const fenceChar = (marker[0] === "~" ? "~" : "`") as "`" | "~";
				const fenceLength = marker.length;
				const info = (fenceMatch[2] ?? "").trim();
				const lang = (info.split(/\s+/, 1)[0] ?? "").toLowerCase();
				const isMermaid = lang === "mermaid";
				const kind = isMermaid ? "mermaid_block" : "code_fence";

				let closeIdx = -1;
				for (let j = lineIdx + 1; j < lines.length; j += 1) {
					const candidate = lines[j];
					if (
						candidate !== undefined &&
						(candidate.hasNewline || isFinal) &&
						isFenceClosingLine(candidate.text, fenceChar, fenceLength)
					) {
						closeIdx = j;
						break;
					}
				}

				if (closeIdx !== -1) {
					const closeLine = lines[closeIdx];
					const endOffset = Math.min(this.source.length, closeLine?.end ?? this.source.length);
					const bodyStart = Math.min(this.source.length, first.end);
					const bodyEnd = Math.min(endOffset, closeLine?.start ?? endOffset);
					const code =
						bodyStart <= bodyEnd ? this.source.slice(bodyStart, bodyEnd).replace(/\r?\n$/, "") : "";
					const raw = this.source.slice(first.start, endOffset);
					const block: MarkdownBlock = isMermaid
						? {
								id: this.nextId("mermaid_block", 0),
								kind: "mermaid_block",
								settled: true,
								chunkIndex: 0,
								utf16Start: first.start,
								utf16End: endOffset,
								raw,
								revision: this.revision,
								referencedLabels: [],
								diagram: code,
								closed: true,
							}
						: {
								id: this.nextId("code_fence", 0),
								kind: "code_fence",
								settled: true,
								chunkIndex: 0,
								utf16Start: first.start,
								utf16End: endOffset,
								raw,
								revision: this.revision,
								referencedLabels: [],
								lang,
								info,
								code,
								fenceChar,
								fenceLength,
								closed: true,
							};
					this.pushSettled(block);
					this.advanceSettledOffset(endOffset);
					continue;
				}

				const raw = this.source.slice(first.start);
				const body = first.end <= this.source.length ? this.source.slice(first.end) : "";
				if (!isFinal && this.exceedsTailLimit(first.start, this.source.length)) {
					const bodyStart = Math.min(this.source.length, first.end);
					const bodySlice = this.source.slice(bodyStart);
					let chunkEnd: number;
					if (!first.hasNewline || bodySlice.length === 0) {
						const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
						chunkEnd = Math.min(this.source.length, first.start + splitLen);
					} else {
						const headerOverhead = bodyStart - first.start;
						const headerBytes = utf8ByteLengthRange(this.source, first.start, bodyStart);
						if (headerOverhead >= this.maxTailChars || headerBytes >= this.maxTailBytes) {
							const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
							chunkEnd = Math.min(this.source.length, first.start + splitLen);
						} else {
							const splitLen = findSafeSplitOffset(
								bodySlice,
								Math.max(1, this.maxTailChars - headerOverhead),
								Math.max(4, this.maxTailBytes - headerBytes),
							);
							chunkEnd = Math.min(this.source.length, bodyStart + splitLen);
						}
					}
					const trailingLine = lines[lines.length - 1];
					if (
						trailingLine !== undefined &&
						!trailingLine.hasNewline &&
						trailingLine.start > bodyStart &&
						chunkEnd > trailingLine.start &&
						isPotentialFenceClosingLine(trailingLine.text, fenceChar)
					) {
						chunkEnd = trailingLine.start;
					}
					if (chunkEnd <= first.start) {
						chunkEnd = Math.min(this.source.length, first.start + 1);
					}
					const chunkCode = chunkEnd > bodyStart ? this.source.slice(bodyStart, chunkEnd) : "";
					const chunkRaw = this.source.slice(first.start, chunkEnd);
					const chunkBlock: MarkdownBlock = isMermaid
						? {
								id: this.nextId("mermaid_block", 0),
								kind: "mermaid_block",
								settled: true,
								chunkIndex: 0,
								utf16Start: first.start,
								utf16End: chunkEnd,
								raw: chunkRaw,
								revision: this.revision,
								referencedLabels: [],
								diagram: chunkCode,
								closed: false,
							}
						: {
								id: this.nextId("code_fence", 0),
								kind: "code_fence",
								settled: true,
								chunkIndex: 0,
								utf16Start: first.start,
								utf16End: chunkEnd,
								raw: chunkRaw,
								revision: this.revision,
								referencedLabels: [],
								lang,
								info,
								code: chunkCode,
								fenceChar,
								fenceLength,
								closed: false,
							};
					this.pushSettled(chunkBlock);
					this.advanceSettledOffset(chunkEnd);
					this.openContinuation = {
						kind,
						lang,
						info,
						fenceChar,
						fenceLength,
						chunkIndex: 1,
					};
					continue;
				}

				const block: MarkdownBlock = isMermaid
					? {
							id: this.nextId("mermaid_block", 0),
							kind: "mermaid_block",
							settled: isFinal,
							chunkIndex: 0,
							utf16Start: first.start,
							utf16End: this.source.length,
							raw,
							revision: this.revision,
							referencedLabels: [],
							diagram: body,
							closed: false,
						}
					: {
							id: this.nextId("code_fence", 0),
							kind: "code_fence",
							settled: isFinal,
							chunkIndex: 0,
							utf16Start: first.start,
							utf16End: this.source.length,
							raw,
							revision: this.revision,
							referencedLabels: [],
							lang,
							info,
							code: body,
							fenceChar,
							fenceLength,
							closed: false,
						};
				if (isFinal) {
					this.pushSettled(block);
					this.advanceSettledOffset(this.source.length);
				} else {
					this.setTailBlock(block);
				}
				break;
			}

			if (first.text.trim() === "$$") {
				let closeIdx = -1;
				for (let j = lineIdx + 1; j < lines.length; j += 1) {
					const candidate = lines[j];
					if (
						candidate !== undefined &&
						(candidate.hasNewline || isFinal) &&
						candidate.text.trim() === "$$"
					) {
						closeIdx = j;
						break;
					}
				}
				if (closeIdx !== -1) {
					const closeLine = lines[closeIdx];
					const endOffset = Math.min(this.source.length, closeLine?.end ?? this.source.length);
					const formula = this.source.slice(first.end, closeLine?.start ?? endOffset).trim();
					this.pushSettled({
						id: this.nextId("math_block", 0),
						kind: "math_block",
						settled: true,
						chunkIndex: 0,
						utf16Start: first.start,
						utf16End: endOffset,
						raw: this.source.slice(first.start, endOffset),
						revision: this.revision,
						referencedLabels: [],
						formula,
						closed: true,
					});
					this.advanceSettledOffset(endOffset);
					continue;
				}
				const raw = this.source.slice(first.start);
				if (!isFinal && this.exceedsTailLimit(first.start, this.source.length)) {
					const bodyStart = Math.min(this.source.length, first.end);
					const bodySlice = this.source.slice(bodyStart);
					const splitLen =
						bodySlice.length > 0
							? findSafeSplitOffset(
									bodySlice,
									Math.max(128, this.maxTailChars - 4),
									Math.max(256, this.maxTailBytes - 4),
								)
							: findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
					const chunkEnd = Math.min(
						this.source.length,
						bodySlice.length > 0 ? bodyStart + splitLen : first.start + splitLen,
					);
					this.pushSettled({
						id: this.nextId("math_block", 0),
						kind: "math_block",
						settled: true,
						chunkIndex: 0,
						utf16Start: first.start,
						utf16End: chunkEnd,
						raw: this.source.slice(first.start, chunkEnd),
						revision: this.revision,
						referencedLabels: [],
						formula: chunkEnd > bodyStart ? this.source.slice(bodyStart, chunkEnd) : "",
						closed: false,
					});
					this.advanceSettledOffset(chunkEnd);
					this.openContinuation = { kind: "math_block", chunkIndex: 1 };
					continue;
				}
				const block: MathBlock = {
					id: this.nextId("math_block", 0),
					kind: "math_block",
					settled: isFinal,
					chunkIndex: 0,
					utf16Start: first.start,
					utf16End: this.source.length,
					raw,
					revision: this.revision,
					referencedLabels: [],
					formula: this.source.slice(first.end).trim(),
					closed: false,
				};
				if (isFinal) {
					this.pushSettled(block);
					this.advanceSettledOffset(this.source.length);
				} else {
					this.setTailBlock(block);
				}
				break;
			}

			const second = lines[lineIdx + 1];
			if (second !== undefined && first.text.includes("|") && TABLE_SEP_RE.test(second.text)) {
				let endIdx = lineIdx + 2;
				let closed = false;
				while (endIdx < lines.length) {
					const candidate = lines[endIdx];
					if (candidate === undefined) break;
					if (isUndecidedLine(candidate, isFinal)) {
						endIdx += 1;
						continue;
					}
					if (candidate.text.trim().length === 0 || !candidate.text.includes("|")) {
						closed = true;
						break;
					}
					endIdx += 1;
				}
				const lastLine = lines[endIdx - 1] ?? second;
				const endOffset = Math.min(this.source.length, lastLine.end);
				const raw = this.source.slice(first.start, endOffset);
				const headers = splitTableCells(first.text);
				const alignments = parseTableAlignments(second.text);
				const rows = lines.slice(lineIdx + 2, endIdx).map((l) => splitTableCells(l.text));
				const refs = new Set<string>();
				const headerInlines = headers.map((c) => parseInlineMarkdown(c, this.linkDefs, refs));
				const rowInlines = rows.map((row) =>
					row.map((c) => parseInlineMarkdown(c, this.linkDefs, refs)),
				);
				const settled = closed || isFinal;
				const block: TableBlock = {
					id: this.nextId("table", 0),
					kind: "table",
					settled,
					chunkIndex: 0,
					utf16Start: first.start,
					utf16End: endOffset,
					raw,
					revision: this.revision,
					referencedLabels: Array.from(refs),
					headers,
					headerInlines,
					alignments,
					rows,
					rowInlines,
				};
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(endOffset);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			if (BLOCKQUOTE_RE.test(first.text)) {
				let endIdx = lineIdx + 1;
				let closed = false;
				while (endIdx < lines.length) {
					const candidate = lines[endIdx];
					if (candidate === undefined) break;
					if (isUndecidedLine(candidate, isFinal)) {
						endIdx += 1;
						continue;
					}
					if (candidate.text.trim().length === 0 || !BLOCKQUOTE_RE.test(candidate.text)) {
						closed = true;
						break;
					}
					endIdx += 1;
				}
				const lastLine = lines[endIdx - 1] ?? first;
				const endOffset = Math.min(this.source.length, lastLine.end);
				const raw = this.source.slice(first.start, endOffset);
				if (!closed && !isFinal && this.exceedsTailLimit(first.start, endOffset)) {
					const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes, true);
					const chunkEnd = Math.min(this.source.length, first.start + splitLen);
					this.pushSettled(
						buildBlockFromRaw(
							this.source.slice(first.start, chunkEnd),
							first.start,
							chunkEnd,
							true,
							0,
							this.nextId("blockquote", 0),
							this.revision,
							this.linkDefs,
							"blockquote",
						),
					);
					this.advanceSettledOffset(chunkEnd);
					this.openContinuation = { kind: "blockquote", chunkIndex: 1 };
					continue;
				}
				const settled = closed || isFinal;
				const block = buildBlockFromRaw(
					raw,
					first.start,
					endOffset,
					settled,
					0,
					this.nextId("blockquote", 0),
					this.revision,
					this.linkDefs,
					"blockquote",
				);
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(endOffset);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			const firstListMatch = LIST_ITEM_RE.exec(first.text);
			if (firstListMatch !== null) {
				const ordered = firstListMatch[2] !== undefined;
				const start = ordered ? Number.parseInt(firstListMatch[2] ?? "1", 10) : 1;
				const baseIndent = leadingSpaces(first.text);
				let endIdx = lineIdx + 1;
				let closed = false;
				while (endIdx < lines.length) {
					const candidate = lines[endIdx];
					if (candidate === undefined) break;
					if (isUndecidedLine(candidate, isFinal)) {
						endIdx += 1;
						continue;
					}
					if (candidate.text.trim().length === 0) {
						closed = true;
						break;
					}
					const nextListMatch = LIST_ITEM_RE.exec(candidate.text);
					if (nextListMatch !== null) {
						const nextOrdered = nextListMatch[2] !== undefined;
						if (nextOrdered !== ordered && leadingSpaces(candidate.text) <= baseIndent) {
							closed = true;
							break;
						}
						endIdx += 1;
						continue;
					}
					if (/^\s{2,}\S/.test(candidate.text)) {
						endIdx += 1;
						continue;
					}
					closed = true;
					break;
				}
				const lastLine = lines[endIdx - 1] ?? first;
				const endOffset = Math.min(this.source.length, lastLine.end);
				const raw = this.source.slice(first.start, endOffset);
				const refs = new Set<string>();
				const items = buildListItems(
					lines.slice(lineIdx, endIdx).map((line) => line.text),
					this.linkDefs,
					refs,
				);
				const settled = closed || isFinal;
				const block: ListBlock = {
					id: this.nextId("list", 0),
					kind: "list",
					settled,
					chunkIndex: 0,
					utf16Start: first.start,
					utf16End: endOffset,
					raw,
					revision: this.revision,
					referencedLabels: Array.from(refs),
					ordered,
					start,
					items,
				};
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(endOffset);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			if (HTML_BLOCK_START_RE.test(first.text)) {
				let endIdx = lineIdx + 1;
				let closed = false;
				while (endIdx < lines.length) {
					const candidate = lines[endIdx];
					if (candidate === undefined) break;
					if (isUndecidedLine(candidate, isFinal)) {
						endIdx += 1;
						continue;
					}
					if (candidate.text.trim().length === 0) {
						closed = true;
						break;
					}
					endIdx += 1;
				}
				const lastLine = lines[endIdx - 1] ?? first;
				const endOffset = Math.min(this.source.length, lastLine.end);
				const raw = this.source.slice(first.start, endOffset);
				if (!closed && !isFinal && this.exceedsTailLimit(first.start, endOffset)) {
					const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
					const chunkEnd = Math.min(this.source.length, first.start + splitLen);
					this.pushSettled(
						buildBlockFromRaw(
							this.source.slice(first.start, chunkEnd),
							first.start,
							chunkEnd,
							true,
							0,
							this.nextId("html_block", 0),
							this.revision,
							this.linkDefs,
							"html_block",
						),
					);
					this.advanceSettledOffset(chunkEnd);
					this.openContinuation = { kind: "html_block", chunkIndex: 1 };
					continue;
				}
				const settled = closed || isFinal;
				const block = buildBlockFromRaw(
					raw,
					first.start,
					endOffset,
					settled,
					0,
					this.nextId("html_block", 0),
					this.revision,
					this.linkDefs,
					"html_block",
				);
				if (settled) {
					this.pushSettled(block);
					this.advanceSettledOffset(endOffset);
					continue;
				}
				this.setTailBlock(block);
				break;
			}

			let endIdx = lineIdx + 1;
			let closed = false;
			while (endIdx < lines.length) {
				if (isNewBlockStart(lines, endIdx, isFinal)) {
					closed = true;
					break;
				}
				endIdx += 1;
			}
			const lastLine = lines[endIdx - 1] ?? first;
			const endOffset = Math.min(this.source.length, lastLine.end);
			const raw = this.source.slice(first.start, endOffset);
			if (!closed && !isFinal && this.exceedsTailLimit(first.start, endOffset)) {
				const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes, true);
				const chunkEnd = Math.min(this.source.length, first.start + splitLen);
				this.pushSettled(
					buildBlockFromRaw(
						this.source.slice(first.start, chunkEnd),
						first.start,
						chunkEnd,
						true,
						0,
						this.nextId("paragraph", 0),
						this.revision,
						this.linkDefs,
						"paragraph",
					),
				);
				this.advanceSettledOffset(chunkEnd);
				this.openContinuation = { kind: "paragraph", chunkIndex: 1 };
				continue;
			}
			const settled = closed || isFinal;
			const block = buildBlockFromRaw(
				raw,
				first.start,
				endOffset,
				settled,
				0,
				this.nextId("paragraph", 0),
				this.revision,
				this.linkDefs,
				"paragraph",
			);
			if (settled) {
				this.pushSettled(block);
				this.advanceSettledOffset(endOffset);
				continue;
			}
			this.setTailBlock(block);
			break;
		}

		this.invalidateDependents(newlyDefinedLabels);
	}

	private advanceContinuation(
		isFinal: boolean,
		lines: readonly LineSpan[],
		start: number,
	): boolean {
		const cont = this.openContinuation;
		if (cont === null) return true;
		if (start >= lines.length) return false;
		const startsAtLineStart =
			this.settledOffset === 0 || this.source[this.settledOffset - 1] === "\n";

		if (cont.kind === "code_fence" || cont.kind === "mermaid_block") {
			let closeIdx = -1;
			for (let i = startsAtLineStart ? start : start + 1; i < lines.length; i += 1) {
				const candidate = lines[i];
				if (
					candidate !== undefined &&
					(candidate.hasNewline || isFinal) &&
					isFenceClosingLine(candidate.text, cont.fenceChar, cont.fenceLength)
				) {
					closeIdx = i;
					break;
				}
			}
			if (closeIdx !== -1) {
				const closeLine = lines[closeIdx];
				const endOffset = Math.min(this.source.length, closeLine?.end ?? this.source.length);
				const bodyEnd = Math.min(endOffset, closeLine?.start ?? endOffset);
				const code = this.source.slice(this.settledOffset, bodyEnd).replace(/\r?\n$/, "");
				const raw = this.source.slice(this.settledOffset, endOffset);
				const block: MarkdownBlock =
					cont.kind === "mermaid_block"
						? {
								id: this.nextId("mermaid_block", cont.chunkIndex),
								kind: "mermaid_block",
								settled: true,
								chunkIndex: cont.chunkIndex,
								utf16Start: this.settledOffset,
								utf16End: endOffset,
								raw,
								revision: this.revision,
								referencedLabels: [],
								diagram: code,
								closed: true,
							}
						: {
								id: this.nextId("code_fence", cont.chunkIndex),
								kind: "code_fence",
								settled: true,
								chunkIndex: cont.chunkIndex,
								utf16Start: this.settledOffset,
								utf16End: endOffset,
								raw,
								revision: this.revision,
								referencedLabels: [],
								lang: cont.lang,
								info: cont.info,
								code,
								fenceChar: cont.fenceChar,
								fenceLength: cont.fenceLength,
								closed: true,
							};
				this.pushSettled(block);
				this.advanceSettledOffset(endOffset);
				this.openContinuation = null;
				return true;
			}
			const raw = this.source.slice(this.settledOffset);
			if (!isFinal && this.exceedsTailLimit(this.settledOffset, this.source.length)) {
				const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
				let chunkEnd = Math.min(this.source.length, this.settledOffset + splitLen);
				const trailingLine = lines[lines.length - 1];
				if (
					trailingLine !== undefined &&
					!trailingLine.hasNewline &&
					trailingLine.start > this.settledOffset &&
					chunkEnd > trailingLine.start &&
					isPotentialFenceClosingLine(trailingLine.text, cont.fenceChar)
				) {
					chunkEnd = trailingLine.start;
				}
				const chunkRaw = this.source.slice(this.settledOffset, chunkEnd);
				const block: MarkdownBlock =
					cont.kind === "mermaid_block"
						? {
								id: this.nextId("mermaid_block", cont.chunkIndex),
								kind: "mermaid_block",
								settled: true,
								chunkIndex: cont.chunkIndex,
								utf16Start: this.settledOffset,
								utf16End: chunkEnd,
								raw: chunkRaw,
								revision: this.revision,
								referencedLabels: [],
								diagram: chunkRaw,
								closed: false,
							}
						: {
								id: this.nextId("code_fence", cont.chunkIndex),
								kind: "code_fence",
								settled: true,
								chunkIndex: cont.chunkIndex,
								utf16Start: this.settledOffset,
								utf16End: chunkEnd,
								raw: chunkRaw,
								revision: this.revision,
								referencedLabels: [],
								lang: cont.lang,
								info: cont.info,
								code: chunkRaw,
								fenceChar: cont.fenceChar,
								fenceLength: cont.fenceLength,
								closed: false,
							};
				this.pushSettled(block);
				this.advanceSettledOffset(chunkEnd);
				this.openContinuation = { ...cont, chunkIndex: cont.chunkIndex + 1 };
				return true;
			}
			const block: MarkdownBlock =
				cont.kind === "mermaid_block"
					? {
							id: this.nextId("mermaid_block", cont.chunkIndex),
							kind: "mermaid_block",
							settled: isFinal,
							chunkIndex: cont.chunkIndex,
							utf16Start: this.settledOffset,
							utf16End: this.source.length,
							raw,
							revision: this.revision,
							referencedLabels: [],
							diagram: raw,
							closed: false,
						}
					: {
							id: this.nextId("code_fence", cont.chunkIndex),
							kind: "code_fence",
							settled: isFinal,
							chunkIndex: cont.chunkIndex,
							utf16Start: this.settledOffset,
							utf16End: this.source.length,
							raw,
							revision: this.revision,
							referencedLabels: [],
							lang: cont.lang,
							info: cont.info,
							code: raw,
							fenceChar: cont.fenceChar,
							fenceLength: cont.fenceLength,
							closed: false,
						};
			if (isFinal) {
				this.pushSettled(block);
				this.advanceSettledOffset(this.source.length);
				this.openContinuation = null;
			} else {
				this.setTailBlock(block);
			}
			return false;
		}

		if (cont.kind === "math_block") {
			let closeIdx = -1;
			for (let i = startsAtLineStart ? start : start + 1; i < lines.length; i += 1) {
				const candidate = lines[i];
				if (
					candidate !== undefined &&
					(candidate.hasNewline || isFinal) &&
					candidate.text.trim() === "$$"
				) {
					closeIdx = i;
					break;
				}
			}
			if (closeIdx !== -1) {
				const closeLine = lines[closeIdx];
				const endOffset = Math.min(this.source.length, closeLine?.end ?? this.source.length);
				const bodyEnd = Math.min(endOffset, closeLine?.start ?? endOffset);
				this.pushSettled({
					id: this.nextId("math_block", cont.chunkIndex),
					kind: "math_block",
					settled: true,
					chunkIndex: cont.chunkIndex,
					utf16Start: this.settledOffset,
					utf16End: endOffset,
					raw: this.source.slice(this.settledOffset, endOffset),
					revision: this.revision,
					referencedLabels: [],
					formula: this.source.slice(this.settledOffset, bodyEnd).trim(),
					closed: true,
				});
				this.advanceSettledOffset(endOffset);
				this.openContinuation = null;
				return true;
			}
			const raw = this.source.slice(this.settledOffset);
			if (!isFinal && this.exceedsTailLimit(this.settledOffset, this.source.length)) {
				const splitLen = findSafeSplitOffset(raw, this.maxTailChars, this.maxTailBytes);
				const chunkEnd = Math.min(this.source.length, this.settledOffset + splitLen);
				const chunkRaw = this.source.slice(this.settledOffset, chunkEnd);
				this.pushSettled({
					id: this.nextId("math_block", cont.chunkIndex),
					kind: "math_block",
					settled: true,
					chunkIndex: cont.chunkIndex,
					utf16Start: this.settledOffset,
					utf16End: chunkEnd,
					raw: chunkRaw,
					revision: this.revision,
					referencedLabels: [],
					formula: chunkRaw,
					closed: false,
				});
				this.advanceSettledOffset(chunkEnd);
				this.openContinuation = { kind: "math_block", chunkIndex: cont.chunkIndex + 1 };
				return true;
			}
			const block: MathBlock = {
				id: this.nextId("math_block", cont.chunkIndex),
				kind: "math_block",
				settled: isFinal,
				chunkIndex: cont.chunkIndex,
				utf16Start: this.settledOffset,
				utf16End: this.source.length,
				raw,
				revision: this.revision,
				referencedLabels: [],
				formula: raw.trim(),
				closed: false,
			};
			if (isFinal) {
				this.pushSettled(block);
				this.advanceSettledOffset(this.source.length);
				this.openContinuation = null;
			} else {
				this.setTailBlock(block);
			}
			return false;
		}

		let endIdx = startsAtLineStart ? start : start + 1;
		let closed = false;
		while (endIdx < lines.length) {
			const candidate = lines[endIdx];
			if (candidate === undefined) break;
			if (isUndecidedLine(candidate, isFinal)) {
				endIdx += 1;
				continue;
			}
			if (cont.kind === "blockquote") {
				if (candidate.text.trim().length === 0 || !BLOCKQUOTE_RE.test(candidate.text)) {
					closed = true;
					break;
				}
			} else if (cont.kind === "html_block") {
				if (candidate.text.trim().length === 0) {
					closed = true;
					break;
				}
			} else if (isNewBlockStart(lines, endIdx, isFinal)) {
				closed = true;
				break;
			}
			endIdx += 1;
		}

		if (endIdx === start) {
			this.openContinuation = null;
			return true;
		}

		const lastLine = lines[endIdx - 1];
		const endOffset = Math.min(this.source.length, lastLine?.end ?? this.source.length);
		const raw = this.source.slice(this.settledOffset, endOffset);
		if (!closed && !isFinal && this.exceedsTailLimit(this.settledOffset, endOffset)) {
			const splitLen = findSafeSplitOffset(
				raw,
				this.maxTailChars,
				this.maxTailBytes,
				cont.kind === "paragraph" || cont.kind === "blockquote",
			);
			const chunkEnd = Math.min(this.source.length, this.settledOffset + splitLen);
			this.pushSettled(
				buildBlockFromRaw(
					this.source.slice(this.settledOffset, chunkEnd),
					this.settledOffset,
					chunkEnd,
					true,
					cont.chunkIndex,
					this.nextId(cont.kind, cont.chunkIndex),
					this.revision,
					this.linkDefs,
					cont.kind,
				),
			);
			this.advanceSettledOffset(chunkEnd);
			this.openContinuation = { ...cont, chunkIndex: cont.chunkIndex + 1 };
			return true;
		}
		const settled = closed || isFinal;
		const block = buildBlockFromRaw(
			raw,
			this.settledOffset,
			endOffset,
			settled,
			cont.chunkIndex,
			this.nextId(cont.kind, cont.chunkIndex),
			this.revision,
			this.linkDefs,
			cont.kind,
		);
		if (settled) {
			this.pushSettled(block);
			this.advanceSettledOffset(endOffset);
			this.openContinuation = null;
			return true;
		}
		this.setTailBlock(block);
		return false;
	}
}

export function createIncrementalMarkdownParser(
	options?: IncrementalMarkdownOptions,
): IncrementalMarkdownParser {
	return new IncrementalMarkdownParser(options);
}

export function parseMarkdown(
	source: string,
	options?: IncrementalMarkdownOptions,
): IncrementalMarkdownSnapshot {
	const parser = new IncrementalMarkdownParser(options);
	parser.append(source);
	return parser.finalize();
}

function inlinesToPlainText(inlines: readonly MarkdownInline[]): string {
	const parts: string[] = [];
	for (const node of inlines) {
		switch (node.kind) {
			case "text":
			case "code":
				parts.push(node.value);
				break;
			case "strong":
			case "em":
			case "del":
			case "link":
				parts.push(inlinesToPlainText(node.children));
				break;
			case "image":
				if (node.alt.length > 0) parts.push(node.alt);
				break;
			case "math_inline":
				parts.push(node.formula);
				break;
			case "mention":
				parts.push(`@${node.handle}`);
				break;
			case "citation":
				parts.push(node.label);
				break;
		}
	}
	return parts.join("");
}

function listToPlainText(list: MarkdownSubList, indent: string): string {
	return list.items
		.map((item, idx) => {
			const prefix = list.ordered ? `${list.start + idx}. ` : "- ";
			const nested = (item.sublists ?? []).map(
				(sub) => `\n${listToPlainText(sub, `${indent}${" ".repeat(prefix.length)}`)}`,
			);
			return `${indent}${prefix}${inlinesToPlainText(item.inlines)}${nested.join("")}`;
		})
		.join("\n");
}

export function markdownSnapshotToPlainText(snapshot: IncrementalMarkdownSnapshot): string {
	const chunks: string[] = [];
	let prevBlock: MarkdownBlock | null = null;
	const pushBlock = (block: MarkdownBlock) => {
		let text = "";
		switch (block.kind) {
			case "heading":
			case "paragraph":
			case "blockquote":
				text = inlinesToPlainText(block.inlines);
				break;
			case "code_fence":
				text = block.code;
				break;
			case "mermaid_block":
				text = block.diagram;
				break;
			case "math_block":
				text = block.formula;
				break;
			case "list":
				text = listToPlainText(block, "");
				break;
			case "table": {
				const headerLine = block.headers.join("\t");
				const rowLines = block.rows.map((row) => row.join("\t"));
				text = [headerLine, ...rowLines].join("\n");
				break;
			}
			case "thematic_break":
				break;
			case "html_block":
				text = block.sanitizedHtml.replace(/<[^>]+>/g, "").trim();
				break;
		}
		const isContinuation =
			block.chunkIndex > 0 &&
			prevBlock !== null &&
			prevBlock.kind === block.kind &&
			chunks.length > 0;
		if (isContinuation && prevBlock !== null) {
			let glue = "";
			if (
				prevBlock.kind === "paragraph" ||
				prevBlock.kind === "blockquote" ||
				prevBlock.kind === "heading"
			) {
				glue = prevBlock.raw.slice(prevBlock.text.length);
			}
			chunks[chunks.length - 1] = `${chunks[chunks.length - 1] ?? ""}${glue}${text}`;
		} else if (text.length > 0) {
			chunks.push(text);
		}
		prevBlock = block;
	};
	for (const block of snapshot.settled) {
		pushBlock(block);
	}
	if (snapshot.tail !== null) {
		pushBlock(snapshot.tail);
	}
	return chunks.filter((chunk) => chunk.length > 0).join("\n\n");
}

export function markdownToPlainText(markdown: string): string {
	return markdownSnapshotToPlainText(parseMarkdown(markdown));
}

const MAX_PARSER_CACHE = 256;
const markdownParserCache = new Map<string, IncrementalMarkdownParser>();

export function resolveCachedMarkdownSnapshot(
	cacheKey: string,
	markdown: string,
	streaming: boolean,
): IncrementalMarkdownSnapshot {
	let parser = markdownParserCache.get(cacheKey);
	if (parser === undefined) {
		parser = new IncrementalMarkdownParser();
		setBoundedCache(markdownParserCache, cacheKey, parser, MAX_PARSER_CACHE);
	}
	const snap = parser.update(markdown);
	if (!streaming) {
		return parser.finalize();
	}
	return snap;
}

export function clearMarkdownParserCache(cacheKey?: string): void {
	if (cacheKey === undefined) {
		markdownParserCache.clear();
	} else {
		markdownParserCache.delete(cacheKey);
	}
}

export interface MarkdownViewCallbacks<Msg> {
	readonly onCopyCode?: ((code: string, lang: string) => Msg) | undefined;
	readonly onOpenLink?: ((href: string) => Msg) | undefined;
	readonly onSelectCitation?: ((sourceId: string) => Msg) | undefined;
}

export interface MarkdownViewProps<Msg> {
	readonly snapshot?: IncrementalMarkdownSnapshot | undefined;
	readonly markdown?: string | undefined;
	readonly cacheKey?: string | undefined;
	readonly theme?: ThemeMode | undefined;
	readonly streaming?: boolean | undefined;
	readonly citations?: readonly Citation[] | undefined;
	readonly highlightedBlocks?: Readonly<Record<string, HighlightedCode>> | undefined;
	readonly renderedMathBlocks?: Readonly<Record<string, RenderedMath>> | undefined;
	readonly renderedMermaidBlocks?: Readonly<Record<string, RenderedMermaid>> | undefined;
	readonly callbacks?: MarkdownViewCallbacks<Msg> | undefined;
	readonly className?: string | undefined;
}

function renderLink<Msg>(
	h: Html.H<Msg>,
	href: string,
	title: string | undefined,
	children: readonly (View.Content<Msg, Scope.Scope> | string)[],
	callbacks?: MarkdownViewCallbacks<Msg>,
) {
	const link = h.a
		.attrs({
			href,
			rel: "noopener noreferrer",
			target: "_blank",
			"data-slot": "markdown-link",
			...(title !== undefined ? { title } : {}),
		})
		.children(children);
	const handler = callbacks?.onOpenLink;
	return handler === undefined
		? link
		: link.on("click", () => handler(href), { preventDefault: true });
}

const BARE_URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;

function trimBareUrl(url: string): string {
	let end = url.length;
	while (end > 0) {
		const ch = url[end - 1] ?? "";
		if (ch === ")") {
			const body = url.slice(0, end);
			if (body.split("(").length >= body.split(")").length) break;
		} else if (!".,:;!?]}*_~'\"".includes(ch)) break;
		end -= 1;
	}
	return url.slice(0, end);
}

function pushLinkifiedText<Msg>(
	h: Html.H<Msg>,
	out: (View.Content<Msg, Scope.Scope> | string)[],
	value: string,
	callbacks?: MarkdownViewCallbacks<Msg>,
): void {
	let last = 0;
	for (const match of value.matchAll(BARE_URL_RE)) {
		const url = trimBareUrl(match[0]);
		const href = sanitizeMarkdownUrl(url);
		if (url.length <= "https://".length || href.length === 0) continue;
		if (match.index > last) out.push(value.slice(last, match.index));
		out.push(renderLink(h, href, undefined, [url], callbacks));
		last = match.index + url.length;
	}
	if (last < value.length) out.push(last === 0 ? value : value.slice(last));
}

function renderInlineNodes<Msg>(
	h: Html.H<Msg>,
	inlines: readonly MarkdownInline[],
	callbacks?: MarkdownViewCallbacks<Msg>,
	linkify = true,
): readonly (View.Content<Msg, Scope.Scope> | string)[] {
	const out: (View.Content<Msg, Scope.Scope> | string)[] = [];
	for (let i = 0; i < inlines.length; i += 1) {
		const node = inlines[i];
		if (node === undefined) continue;
		switch (node.kind) {
			case "text":
				if (linkify && node.value.includes("http"))
					pushLinkifiedText(h, out, node.value, callbacks);
				else out.push(node.value);
				break;
			case "code":
				out.push(h.code.attr("data-slot", "inline-code").children(node.value));
				break;
			case "strong":
				out.push(h.strong.children(renderInlineNodes(h, node.children, callbacks, linkify)));
				break;
			case "em":
				out.push(h.em.children(renderInlineNodes(h, node.children, callbacks, linkify)));
				break;
			case "del":
				out.push(h.del.children(renderInlineNodes(h, node.children, callbacks, linkify)));
				break;
			case "link":
				out.push(
					renderLink(
						h,
						node.href,
						node.title,
						renderInlineNodes(h, node.children, callbacks, false),
						callbacks,
					),
				);
				break;
			case "image":
				out.push(
					h.img.attrs({
						src: node.src,
						alt: node.alt,
						loading: "lazy",
						"data-slot": "markdown-image",
						...(node.title !== undefined ? { title: node.title } : {}),
					}),
				);
				break;
			case "math_inline":
				out.push(
					h.span
						.attrs({ "data-slot": "math-inline", "data-formula": node.formula })
						.onMount(InlineMathMount({ formula: node.formula }))
						.children(node.formula),
				);
				break;
			case "mention":
				out.push(
					h.span
						.attrs({ "data-slot": "mention", "data-handle": node.handle })
						.children(`@${node.handle}`),
				);
				break;
			case "citation": {
				let badge = h.button
					.attrs({
						type: "button",
						"data-slot": "citation",
						"data-source-id": node.sourceId,
					})
					.children(node.label);
				if (callbacks?.onSelectCitation !== undefined) {
					const onSelect = callbacks.onSelectCitation;
					badge = badge.on("click", () => onSelect(node.sourceId));
				}
				out.push(badge);
				break;
			}
		}
	}
	return out;
}

function renderHeading<Msg>(
	h: Html.H<Msg>,
	block: HeadingBlock,
	callbacks?: MarkdownViewCallbacks<Msg>,
) {
	const attrs = {
		"data-slot": "md-heading",
		"data-block-id": block.id,
		"data-level": String(block.level),
	};
	const children = renderInlineNodes(h, block.inlines, callbacks);
	switch (block.level) {
		case 1:
			return h.h1.key(block.id).attrs(attrs).children(children);
		case 2:
			return h.h2.key(block.id).attrs(attrs).children(children);
		case 3:
			return h.h3.key(block.id).attrs(attrs).children(children);
		case 4:
			return h.h4.key(block.id).attrs(attrs).children(children);
		case 5:
			return h.h5.key(block.id).attrs(attrs).children(children);
		case 6:
			return h.h6.key(block.id).attrs(attrs).children(children);
	}
}

function renderList<Msg>(
	h: Html.H<Msg>,
	list: MarkdownSubList,
	key: string,
	callbacks?: MarkdownViewCallbacks<Msg>,
	extraAttrs: Readonly<Record<string, string>> = {},
): View.Content<Msg, Scope.Scope> {
	const listItems = list.items.map((item, idx) =>
		h.li
			.key(`${key}-i-${idx}`)
			.attrs({
				"data-slot": "md-list-item",
				...(item.checked !== undefined ? { "data-checked": item.checked ? "true" : "false" } : {}),
			})
			.children(
				item.checked !== undefined
					? h.input.attrs({
							type: "checkbox",
							disabled: "",
							...(item.checked ? { checked: "" } : {}),
							"aria-label": item.text,
						})
					: null,
				renderInlineNodes(h, item.inlines, callbacks),
				(item.sublists ?? []).map((sub, subIdx) =>
					renderList(h, sub, `${key}-i-${idx}-s-${subIdx}`, callbacks),
				),
			),
	);
	const attrs = {
		"data-slot": "md-list",
		"data-ordered": list.ordered ? "true" : "false",
		...(list.ordered && list.start !== 1 ? { start: String(list.start) } : {}),
		...extraAttrs,
	};
	return list.ordered
		? h.ol.key(key).attrs(attrs).children(listItems)
		: h.ul.key(key).attrs(attrs).children(listItems);
}

export function renderMarkdownBlock<Msg>(
	h: Html.H<Msg>,
	block: MarkdownBlock,
	highlighted?: HighlightedCode,
	renderedMath?: RenderedMath,
	renderedMermaid?: RenderedMermaid,
	callbacks?: MarkdownViewCallbacks<Msg>,
	theme?: ThemeMode,
) {
	const streamingAttr = block.settled ? {} : { "data-streaming": "true" };
	switch (block.kind) {
		case "heading":
			return renderHeading(h, block, callbacks);
		case "paragraph":
			return h.p
				.key(block.id)
				.attrs({
					"data-slot": "md-paragraph",
					"data-block-id": block.id,
					"data-chunk-index": String(block.chunkIndex),
					...streamingAttr,
				})
				.children(renderInlineNodes(h, block.inlines, callbacks));
		case "code_fence": {
			const onCopy = callbacks?.onCopyCode;
			const tokens =
				highlighted ??
				(block.closed && block.lang.trim().length > 0
					? highlightCodeSync(block.code, block.lang, theme ?? "dark")
					: undefined);
			const codeContent =
				tokens !== undefined
					? tokens.lines.map((line, lineIdx) =>
							h.span
								.key(`${block.id}-l-${lineIdx}`)
								.attr("data-slot", "code-line")
								.children(
									line.map((tok, tokIdx) =>
										h.span
											.key(`${block.id}-l-${lineIdx}-t-${tokIdx}`)
											.style(tok.color !== undefined ? { color: tok.color } : {})
											.children(tok.content),
									),
									lineIdx < tokens.lines.length - 1 ? "\n" : null,
								),
						)
					: block.code;
			return h.div
				.key(block.id)
				.attrs({
					"data-slot": "md-code-fence",
					"data-block-id": block.id,
					"data-lang": block.lang || "text",
					"data-chunk-index": String(block.chunkIndex),
					"data-closed": block.closed ? "true" : "false",
					...streamingAttr,
				})
				.children(
					h.div.attr("data-slot", "md-code-header").children(
						block.lang.trim().length > 0
							? Badge(h, { variant: "outline", children: block.lang })
							: null,
						onCopy !== undefined
							? Button(h, {
									variant: "ghost",
									size: "sm",
									icon: "copy",
									ariaLabel: "Copy code",
									onPress: onCopy(block.code, block.lang || "text"),
									children: "Copy",
								})
							: null,
					),
					h.pre.attr("data-slot", "md-code-pre").children(
						h.code
							.key(`${block.id}-${tokens?.engine ?? "plain"}-${theme ?? "dark"}`)
							.attrs(tokens?.engine === "shiki" ? { "data-engine": "shiki" } : {})
							.onMount(
								MarkdownCodeHighlightMount({
									code: block.code,
									lang: block.lang,
									theme: theme ?? "dark",
									highlighted: tokens?.engine === "shiki" || !block.closed,
								}),
							)
							.children(codeContent),
					),
				);
		}
		case "blockquote":
			return h.blockquote
				.key(block.id)
				.attrs({
					"data-slot": "md-blockquote",
					"data-block-id": block.id,
					...streamingAttr,
				})
				.children(renderInlineNodes(h, block.inlines, callbacks));
		case "list":
			return renderList(h, block, block.id, callbacks, streamingAttr);
		case "table":
			return h.div
				.key(block.id)
				.attrs({
					"data-slot": "md-table-wrap",
					"data-block-id": block.id,
					...streamingAttr,
				})
				.children(
					h.table.attr("data-slot", "md-table").children(
						h.thead.children(
							h.tr.children(
								block.headerInlines.map((cellInlines, colIdx) => {
									const align = block.alignments[colIdx] ?? null;
									return h.th
										.key(`${block.id}-h-${colIdx}`)
										.style(align !== null ? { textAlign: align } : {})
										.children(renderInlineNodes(h, cellInlines, callbacks));
								}),
							),
						),
						h.tbody.children(
							block.rowInlines.map((row, rowIdx) =>
								h.tr.key(`${block.id}-r-${rowIdx}`).children(
									row.map((cellInlines, colIdx) => {
										const align = block.alignments[colIdx] ?? null;
										return h.td
											.key(`${block.id}-r-${rowIdx}-c-${colIdx}`)
											.style(align !== null ? { textAlign: align } : {})
											.children(renderInlineNodes(h, cellInlines, callbacks));
									}),
								),
							),
						),
					),
				);
		case "thematic_break":
			return h.hr.key(block.id).attrs({
				"data-slot": "md-thematic-break",
				"data-block-id": block.id,
			});
		case "math_block":
			return h.div
				.key(block.id)
				.attrs({
					"data-slot": "md-math-block",
					"data-block-id": block.id,
					"data-engine": renderedMath?.engine ?? "pending",
					...streamingAttr,
				})
				.onMount(
					MathBlockMount({
						formula: block.formula,
						html: renderedMath?.html,
						engine: renderedMath?.engine,
					}),
				)
				.children(h.pre.children(block.formula));
		case "mermaid_block":
			return h.div
				.key(block.id)
				.attrs({
					"data-slot": "md-mermaid-block",
					"data-block-id": block.id,
					"data-engine": renderedMermaid?.engine ?? "pending",
					...streamingAttr,
				})
				.onMount(
					MermaidBlockMount({
						blockId: block.id,
						diagram: block.diagram,
						theme: theme ?? "dark",
						svg: renderedMermaid?.svg,
						css: renderedMermaid?.css,
						engine: renderedMermaid?.engine,
					}),
				)
				.children(h.pre.children(block.diagram));
		case "html_block":
			return h.div
				.key(block.id)
				.attrs({
					"data-slot": "md-html-block",
					"data-block-id": block.id,
					"data-sanitized": "true",
					...streamingAttr,
				})
				.children(block.sanitizedHtml);
	}
}

export function MarkdownView<Msg>(h: Html.H<Msg>, props: MarkdownViewProps<Msg>) {
	let snapshot: IncrementalMarkdownSnapshot;
	if (props.snapshot !== undefined) {
		snapshot = props.snapshot;
	} else if (props.markdown !== undefined && props.cacheKey !== undefined) {
		snapshot = resolveCachedMarkdownSnapshot(
			props.cacheKey,
			props.markdown,
			props.streaming === true,
		);
	} else if (props.markdown !== undefined && props.streaming === true) {
		const parser = new IncrementalMarkdownParser();
		snapshot = parser.append(props.markdown);
	} else {
		snapshot = props.markdown !== undefined ? parseMarkdown(props.markdown) : parseMarkdown("");
	}
	const highlightedMap = props.highlightedBlocks;
	const mathMap = props.renderedMathBlocks;
	const mermaidMap = props.renderedMermaidBlocks;

	const settledNodes = snapshot.settled.map((block) =>
		h.lazy(
			renderMarkdownBlock,
			block,
			highlightedMap?.[block.id],
			mathMap?.[block.id],
			mermaidMap?.[block.id],
			props.callbacks,
			props.theme,
		),
	);

	const tailNode =
		snapshot.tail !== null
			? renderMarkdownBlock(
					h,
					snapshot.tail,
					highlightedMap?.[snapshot.tail.id],
					mathMap?.[snapshot.tail.id],
					mermaidMap?.[snapshot.tail.id],
					props.callbacks,
					props.theme,
				)
			: null;

	return h.div
		.class("hudson-markdown", props.className)
		.attrs({
			"data-slot": "markdown",
			"data-theme": props.theme ?? "dark",
			"data-streaming": props.streaming === true || snapshot.tail !== null ? "true" : "false",
			"data-settled-count": String(snapshot.settled.length),
		})
		.children(settledNodes, tailNode);
}
