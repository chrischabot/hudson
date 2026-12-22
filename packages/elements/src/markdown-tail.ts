import type {
	MarkdownInline,
	MarkdownLinkDef,
	ParagraphBlock,
	parseInlineMarkdown,
} from "./markdown.ts";

const INLINE_TRIGGER_RE = /[\\`$![\]()*_~@]/;
const DELIMITER_GUARD_RE = /[\\`$![\]()*_~@<]/;

function isPlainParagraphLineStartCode(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code >= 0x80;
}

function isLockedParagraphLine(source: string, lineStart: number, lineEnd: number): boolean {
	if (lineEnd <= lineStart) return false;
	const firstCode = source.charCodeAt(lineStart);
	if (isPlainParagraphLineStartCode(firstCode)) return true;
	let p = lineStart;
	let spaces = 0;
	while (p < lineEnd && spaces < 3 && source.charCodeAt(p) === 32) {
		p += 1;
		spaces += 1;
	}
	if (p >= lineEnd) return false;
	const lead = source.charCodeAt(p);
	if (isPlainParagraphLineStartCode(lead)) return true;
	if (lead === 42 || lead === 95) {
		if (p + 1 >= lineEnd) return false;
		const next = source.charCodeAt(p + 1);
		if (next === 32 || next === 9) return false;
		const scanEnd = Math.min(lineEnd, p + 12);
		for (let i = p + 1; i < scanEnd; i += 1) {
			const c = source.charCodeAt(i);
			if (c !== lead && c !== 32 && c !== 9) {
				return true;
			}
		}
	}
	return false;
}

function hasNoUnconsumedDelimiters(nodes: readonly MarkdownInline[]): boolean {
	for (const node of nodes) {
		if (node.kind === "text" && DELIMITER_GUARD_RE.test(node.value)) {
			return false;
		}
		if (
			(node.kind === "strong" ||
				node.kind === "em" ||
				node.kind === "del" ||
				node.kind === "link") &&
			!hasNoUnconsumedDelimiters(node.children)
		) {
			return false;
		}
	}
	return true;
}

function mergeInlineNodes(
	left: readonly MarkdownInline[],
	right: readonly MarkdownInline[],
): readonly MarkdownInline[] {
	if (left.length === 0) return right;
	if (right.length === 0) return left;
	const lastLeft = left[left.length - 1];
	const firstRight = right[0];
	if (
		lastLeft !== undefined &&
		firstRight !== undefined &&
		lastLeft.kind === "text" &&
		firstRight.kind === "text"
	) {
		const merged = left.slice();
		merged[merged.length - 1] = { kind: "text", value: lastLeft.value + firstRight.value };
		for (const node of right.slice(1)) merged.push(node);
		return merged;
	}
	return left.concat(right);
}

export class ParagraphTail {
	private prefix = "";
	private prefixNodes: readonly MarkdownInline[] = [];
	private prefixRefs: readonly string[] = [];
	private raw: string;
	private text: string;
	private nodes: readonly MarkdownInline[];
	private refs: readonly string[];

	private constructor(
		private readonly start: ParagraphBlock,
		private readonly definitions: ReadonlyMap<string, MarkdownLinkDef>,
		private readonly parse: typeof parseInlineMarkdown,
	) {
		this.raw = start.raw;
		this.text = start.text;
		this.nodes = start.inlines;
		this.refs = start.referencedLabels;
	}

	static open(
		block: ParagraphBlock,
		definitions: ReadonlyMap<string, MarkdownLinkDef>,
		parse: typeof parseInlineMarkdown,
	): ParagraphTail | null {
		if (block.settled || !block.text || block.raw.endsWith("\r")) return null;
		const line = block.raw.lastIndexOf("\n") + 1;
		if (!isLockedParagraphLine(block.raw, line, block.raw.length)) return null;
		return new ParagraphTail(block, definitions, parse);
	}

	private appendPlain(delta: string): boolean {
		if (INLINE_TRIGGER_RE.test(delta)) return false;
		const trailing = this.raw.length - this.text.length;
		if (
			!trailing &&
			(this.text.endsWith("\\") ||
				this.text.endsWith("@") ||
				this.text.endsWith("_") ||
				this.nodes.at(-1)?.kind === "mention")
		)
			return false;
		const next = trailing ? this.raw.slice(this.text.length) + delta : delta;
		this.raw += delta;
		const visible = next.trimEnd();
		if (visible) {
			this.text += visible;
			this.nodes = mergeInlineNodes(this.nodes, [{ kind: "text", value: visible }]);
		}
		return true;
	}

	private commitPrefix(): void {
		if (this.text.length < 128) return;
		const last = this.text.lastIndexOf(" ", this.text.length - 16);
		if (last < 64) return;
		const fragment = this.text.slice(0, last + 1);
		const refs = new Set<string>();
		const nodes = this.parse(fragment, this.definitions, refs);
		if (!hasNoUnconsumedDelimiters(nodes)) return;
		this.prefix += fragment;
		this.prefixNodes = mergeInlineNodes(this.prefixNodes, nodes);
		if (refs.size) this.prefixRefs = Array.from(new Set([...this.prefixRefs, ...refs]));
		this.raw = this.raw.slice(fragment.length);
		this.text = this.text.slice(fragment.length);
	}

	append(delta: string, revision: number): ParagraphBlock {
		if (!this.appendPlain(delta)) {
			this.raw += delta;
			this.text = this.raw.trimEnd();
			this.commitPrefix();
			const refs = new Set(this.prefixRefs);
			this.nodes = this.parse(this.text, this.definitions, refs);
			this.refs = Array.from(refs);
		}
		const { id, chunkIndex, utf16Start } = this.start;
		const left = this.prefixNodes;
		const right = this.nodes;
		let cached: readonly MarkdownInline[] | undefined;
		return {
			id,
			kind: "paragraph",
			settled: false,
			chunkIndex,
			utf16Start,
			utf16End: utf16Start + this.prefix.length + this.raw.length,
			raw: this.prefix + this.raw,
			text: this.prefix + this.text,
			revision,
			referencedLabels: this.refs,
			get inlines() {
				cached ??= mergeInlineNodes(left, right);
				return cached;
			},
		};
	}
}

export const SEAL_MIN_NODES = 127;
const REF_DEF_RE = /^\s*\[[^\]]+\]:\s+/m;
const ISSUE_OR_SHA_RE = /(?:^|[\s(])(?:#\d+|[0-9a-f]{7,40})\b/i;

interface SealedMarkdownPartition {
	readonly sealed: readonly string[];
	readonly tail: string;
	readonly bypassed: boolean;
}

export function splitSealedMarkdownBlocks(
	markdown: string,
	minNodes: number = SEAL_MIN_NODES,
): SealedMarkdownPartition {
	if (REF_DEF_RE.test(markdown) || ISSUE_OR_SHA_RE.test(markdown))
		return { sealed: [], tail: markdown, bypassed: true };
	const blocks = markdown.split(/\n{2,}/);
	if (blocks.length <= minNodes) return { sealed: [], tail: markdown, bypassed: false };
	return { sealed: blocks.slice(0, -1), tail: blocks.at(-1) ?? "", bypassed: false };
}
