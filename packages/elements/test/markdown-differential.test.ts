import { describe, expect, test } from "bun:test";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import type { UiNode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as fc from "fast-check";
import { Window } from "happy-dom";
import {
	clearMarkdownParserCache,
	createIncrementalMarkdownParser,
	fallbackHighlightCode,
	highlightCode,
	type IncrementalMarkdownSnapshot,
	loadShikiHighlighter,
	MAX_UNCLOSED_TAIL_CHARS,
	type MarkdownBlock,
	MarkdownView,
	markdownSnapshotToPlainText,
	markdownToPlainText,
	parseMarkdown,
	resolveCachedMarkdownSnapshot,
} from "../src/index.ts";

const seed = Number(process.env.FC_SEED ?? 0x5eed0007);

function params<T>(numRuns: number, examples: readonly T[] = []): fc.Parameters<T> {
	return { seed, numRuns, verbose: 1, examples: [...examples] };
}

const word = fc.constantFrom(
	"alpha",
	"beta",
	"Gamma",
	"delta9",
	"x",
	"é",
	"naïve",
	"日本語",
	"😀",
	"👩‍👩‍👧",
	"🇳🇱",
	"á",
	"𝔘𝔫𝔦",
	"#tag",
	"1.",
	"-",
	"*",
	"_",
	"|",
	">",
	"$",
	"\\*",
	"\\",
	"@",
	"<b>",
	"[",
	"]",
	"(",
	")",
);

const inlineAtom = fc.oneof(
	{ weight: 6, arbitrary: word },
	{ weight: 1, arbitrary: word.map((w) => `\`${w}\``) },
	{ weight: 1, arbitrary: word.map((w) => `**${w}**`) },
	{ weight: 1, arbitrary: word.map((w) => `*${w}*`) },
	{ weight: 1, arbitrary: word.map((w) => `_${w}_`) },
	{ weight: 1, arbitrary: word.map((w) => `~~${w}~~`) },
	{ weight: 1, arbitrary: word.map((w) => `[${w}](https://example.com/${encodeURIComponent(w)})`) },
	{ weight: 1, arbitrary: word.map((w) => `![${w}](https://example.com/i.png)`) },
	{ weight: 1, arbitrary: word.map((w) => `[${w}][ref]`) },
	{ weight: 1, arbitrary: fc.constantFrom("$x^2$", "$a_b$", "$ x $") },
	{ weight: 1, arbitrary: fc.constantFrom("@owner", "@a.b-c", "(@x)") },
	{
		weight: 1,
		arbitrary: fc.constantFrom("https://example.com/a?b=c", "<span>hi</span>", "&amp;"),
	},
);

const inlineLine = fc.array(inlineAtom, { minLength: 1, maxLength: 6 }).chain((atoms) =>
	fc
		.array(fc.constantFrom(" ", " ", "  ", "\t"), {
			minLength: atoms.length,
			maxLength: atoms.length,
		})
		.map((gaps) => atoms.map((atom, i) => (i === 0 ? atom : `${gaps[i]}${atom}`)).join("")),
);

const codeLine = fc.constantFrom(
	"const x = 1;",
	"  return y;",
	"",
	"# not a heading",
	"- not a list",
	"``` inner",
	"~~~",
	"| a | b |",
	"$$",
	"😀 emoji",
	"\tindented",
	"<div>raw</div>",
);

const fenceLang = fc.constantFrom(
	"",
	"typescript",
	"javascript",
	"json",
	"bash",
	"css",
	"html",
	"text",
	"mermaid",
);

const block = fc.oneof(
	inlineLine.chain((text) =>
		fc.integer({ min: 1, max: 7 }).map((level) => `${"#".repeat(level)} ${text}`),
	),
	fc.array(inlineLine, { minLength: 1, maxLength: 3 }).map((lines) => lines.join("\n")),
	fc
		.array(
			fc.tuple(
				fc.constantFrom("- ", "* ", "+ ", "1. ", "2) ", "- [ ] ", "- [x] ", "  - ", "    1. "),
				inlineLine,
			),
			{ minLength: 1, maxLength: 4 },
		)
		.map((items) => items.map(([marker, text]) => `${marker}${text}`).join("\n")),
	fc
		.tuple(
			fc.constantFrom("```", "````", "~~~"),
			fenceLang,
			fc.array(codeLine, { maxLength: 4 }),
			fc.boolean(),
		)
		.map(([fence, lang, lines, closed]) =>
			[`${fence}${lang}`, ...lines, ...(closed ? [fence] : [])].join("\n"),
		),
	fc
		.tuple(
			fc.array(word, { minLength: 1, maxLength: 3 }),
			fc.constantFrom("---", ":--", "--:", ":-:"),
			fc.array(fc.array(inlineLine, { minLength: 1, maxLength: 3 }), { maxLength: 3 }),
		)
		.map(([headers, align, rows]) =>
			[
				`| ${headers.join(" | ")} |`,
				`|${headers.map(() => align).join("|")}|`,
				...rows.map((row) => `| ${row.join(" | ")} |`),
			].join("\n"),
		),
	fc
		.array(fc.tuple(fc.constantFrom("> ", ">", " > "), inlineLine), { minLength: 1, maxLength: 3 })
		.map((lines) => lines.map(([marker, text]) => `${marker}${text}`).join("\n")),
	fc.constantFrom("---", "***", "___", "- - -"),
	fc
		.tuple(fc.constantFrom("x^2 + y^2", "\\frac{a}{b}", "e^{i\\pi}"), fc.boolean())
		.map(([formula, closed]) => ["$$", formula, ...(closed ? ["$$"] : [])].join("\n")),
	fc.constantFrom(
		"<div>html block</div>",
		"<details>\n<summary>more</summary>\nbody\n</details>",
		"<!-- comment -->",
		"<script>alert(1)</script>",
	),
	fc.constantFrom(
		"[ref]: https://example.com/ref",
		'[Ref]: <https://example.com/r> "Title"',
		"[other]: javascript:alert(1)",
	),
	fc.constantFrom(
		"#hashtag",
		"***bold***",
		"  continued",
		" >quote",
		"$$x$$",
		"---x",
		"1.5 million",
		"-not-a-list",
		"|not|a|table|",
		"<notatag",
	),
);

const separator = fc.constantFrom("\n", "\n\n", "\n\n\n", "\n \n", "\n");

const markdownDoc = fc
	.tuple(
		fc.array(fc.tuple(block, separator), { minLength: 1, maxLength: 8 }),
		fc.constantFrom("", "\n", "\n\n", " "),
		fc.boolean(),
	)
	.map(([parts, trailer, crlf]) => {
		const text =
			parts
				.map(([b, sep]) => `${b}${sep}`)
				.join("")
				.replace(/\n+$/, "") + trailer;
		return crlf ? text.replace(/\n/g, "\r\n") : text;
	});

function splitAt(doc: string, cuts: readonly number[]): { doc: string; chunks: string[] } {
	const sorted = cuts.filter((c) => c > 0 && c < doc.length).sort((a, b) => a - b);
	const chunks: string[] = [];
	let prev = 0;
	for (const cut of sorted) {
		chunks.push(doc.slice(prev, cut));
		prev = cut;
	}
	chunks.push(doc.slice(prev));
	return { doc, chunks: chunks.filter((c) => c.length > 0) };
}

const chunked = markdownDoc.chain((doc) =>
	fc.oneof(
		{
			weight: 5,
			arbitrary: fc
				.uniqueArray(fc.integer({ min: 1, max: Math.max(1, doc.length - 1) }), {
					maxLength: Math.min(48, doc.length),
				})
				.map((cuts) => splitAt(doc, cuts)),
		},
		{
			weight: 1,
			arbitrary: fc.constant(
				splitAt(
					doc,
					Array.from({ length: doc.length }, (_, i) => i),
				),
			),
		},
	),
);

type Normalized = Record<string, unknown>;

function normalizeBlock(b: MarkdownBlock): Normalized {
	const { id: _id, revision: _revision, ...rest } = b;
	return rest;
}

function structuralBlock(b: MarkdownBlock): Normalized {
	return {
		kind: b.kind,
		chunkIndex: b.chunkIndex,
		utf16Start: b.utf16Start,
		utf16End: b.utf16End,
		raw: b.raw,
	};
}

function normalizeSnapshot(s: IncrementalMarkdownSnapshot): readonly Normalized[] {
	return s.blocks.map(normalizeBlock);
}

function streamChunks(chunks: readonly string[]): {
	readonly final: IncrementalMarkdownSnapshot;
	readonly steps: readonly IncrementalMarkdownSnapshot[];
} {
	const parser = createIncrementalMarkdownParser();
	const steps: IncrementalMarkdownSnapshot[] = [];
	for (const chunk of chunks) {
		steps.push(parser.append(chunk));
	}
	return { final: parser.finalize(), steps };
}

const splitRegressions: readonly [{ doc: string; chunks: string[] }][] = [
	[{ doc: "para\n#hashtag", chunks: ["para\n#", "hashtag"] }],
	[{ doc: "- a\n  - b", chunks: ["- a\n  ", "- b"] }],
	[{ doc: "> a\n >b", chunks: ["> a\n ", ">b"] }],
	[{ doc: "x\na|b\n---x", chunks: ["x\na|b\n---", "x"] }],
	[{ doc: "a\n\n   #x", chunks: ["a\n\n   ", "#x"] }],
	[{ doc: "| a |\n|---|\n | b |", chunks: ["| a |\n|---|\n ", "| b |"] }],
	[{ doc: "<div>a\n b</div>", chunks: ["<div>a\n ", "b</div>"] }],
	[{ doc: "para\n***bold***", chunks: ["para\n***", "bold***"] }],
	[{ doc: "1. a\n   continued", chunks: ["1. a\n   ", "continued"] }],
	[{ doc: "text\n$$x$$", chunks: ["text\n$$", "x$$"] }],
];

let renderHostCounter = 0;

async function renderToHtmlString(
	render: (h: Html.H<string>) => UiNode<string, Scope.Scope>,
): Promise<string> {
	const Host = Html.component({
		name: `MarkdownDifferentialHost_${++renderHostCounter}`,
		model: Schema.Null,
		message: Schema.String,
	}).make({
		init: () => null,
		update: ($) => $.model,
		view: (h) => h.div.children(render(h)),
	});
	const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Host, {}));
	return html;
}

function normalizeHtml(html: string): string {
	return html
		.replace(/MarkdownDifferentialHost_\d+/g, "MarkdownDifferentialHost")
		.replace(/\s(?:data-block-id|data-key|key)="[^"]*"/g, "");
}

const happyWindow = new Window();

function codeTexts(html: string): readonly string[] {
	const document = happyWindow.document;
	const host = document.createElement("div");
	host.innerHTML = html;
	return Array.from(host.querySelectorAll('[data-slot="md-code-pre"] code')).map(
		(node) => node.textContent ?? "",
	);
}

describe("@hudson/elements markdown streaming differential", () => {
	test("earlier streamed paragraphs keep their links, formatting and exact copy text after more tokens arrive", () => {
		const parser = createIncrementalMarkdownParser();
		const formatted = "Tokyo 🧭 *em* **bold** [guide](https://example.org/東京)  ";
		const doc = `Start ${formatted.repeat(21)}finish @owner   \r\n\r\nNext`;
		const kept: IncrementalMarkdownSnapshot[] = [];
		for (let i = 0; i < doc.length; i++) {
			const stage = parser.append(doc.charAt(i));
			if (i % 17 === 0 || i >= doc.length - 26) kept.push(stage);
		}
		expect(normalizeSnapshot(parser.finalize())).toEqual(normalizeSnapshot(parseMarkdown(doc)));
		parser.update("New message");
		for (const stage of kept.reverse()) {
			const oneShot = createIncrementalMarkdownParser().append(doc.slice(0, stage.length));
			expect(normalizeSnapshot(stage)).toEqual(normalizeSnapshot(oneShot));
			expect(markdownSnapshotToPlainText(stage)).toBe(markdownSnapshotToPlainText(oneShot));
		}
	});

	test("any chunk split of a document streams to the same finalized blocks as a single full parse", () => {
		fc.assert(
			fc.property(chunked, ({ doc, chunks }) => {
				const { final } = streamChunks(chunks);
				const oneShot = parseMarkdown(doc);
				expect(final.finalized).toBe(true);
				expect(final.length).toBe(doc.length);
				expect(final.tail).toBeNull();
				expect(final.blocks.every((b) => b.settled)).toBe(true);
				expect(normalizeSnapshot(final)).toEqual(normalizeSnapshot(oneShot));
				expect(markdownSnapshotToPlainText(final)).toBe(markdownToPlainText(doc));
			}),
			params(400, splitRegressions),
		);
	});

	test("settled blocks are never revised mid-stream and the live tail never overlaps them", () => {
		fc.assert(
			fc.property(chunked, ({ doc, chunks }) => {
				const { steps } = streamChunks(chunks);
				const finalStructure = parseMarkdown(doc).settled.map(structuralBlock);
				let consumed = 0;
				let previousSettled = 0;
				for (let i = 0; i < steps.length; i += 1) {
					const step = steps[i];
					if (step === undefined) continue;
					consumed += chunks[i]?.length ?? 0;
					expect(step.length).toBe(consumed);
					expect(step.finalized).toBe(false);
					expect(step.settled.length).toBeGreaterThanOrEqual(previousSettled);
					previousSettled = step.settled.length;
					expect(step.settled.map(structuralBlock)).toEqual(
						finalStructure.slice(0, step.settled.length),
					);
					expect(step.settled.every((b) => b.settled)).toBe(true);
					const lastSettled = step.settled[step.settled.length - 1];
					if (step.tail !== null) {
						expect(step.tail.settled).toBe(false);
						expect(step.tail.utf16Start).toBeGreaterThanOrEqual(lastSettled?.utf16End ?? 0);
						expect(step.tail.utf16End).toBeLessThanOrEqual(consumed);
						expect(step.tail.raw).toBe(doc.slice(step.tail.utf16Start, step.tail.utf16End));
					}
					for (const b of step.settled) {
						expect(b.raw).toBe(doc.slice(b.utf16Start, b.utf16End));
					}
				}
			}),
			params(300, splitRegressions),
		);
	});

	test("cached update() growth, one-shot parse, and snapshot props render identical MarkdownView HTML", async () => {
		await loadShikiHighlighter();
		let run = 0;
		await fc.assert(
			fc.asyncProperty(chunked, async ({ doc, chunks }) => {
				run += 1;
				const cacheKey = `md-differential-${run}`;
				clearMarkdownParserCache(cacheKey);
				let prefix = "";
				for (const chunk of chunks) {
					prefix += chunk;
					resolveCachedMarkdownSnapshot(cacheKey, prefix, true);
				}
				const cachedFinal = resolveCachedMarkdownSnapshot(cacheKey, doc, false);
				expect(normalizeSnapshot(cachedFinal)).toEqual(normalizeSnapshot(parseMarkdown(doc)));
				const viaCache = await renderToHtmlString((h) =>
					MarkdownView(h, { markdown: doc, cacheKey, streaming: false, theme: "dark" }),
				);
				const viaMarkdown = await renderToHtmlString((h) =>
					MarkdownView(h, { markdown: doc, theme: "dark" }),
				);
				const viaSnapshot = await renderToHtmlString((h) =>
					MarkdownView(h, { snapshot: streamChunks(chunks).final, theme: "dark" }),
				);
				clearMarkdownParserCache(cacheKey);
				expect(normalizeHtml(viaCache)).toBe(normalizeHtml(viaMarkdown));
				expect(normalizeHtml(viaSnapshot)).toBe(normalizeHtml(viaMarkdown));
			}),
			params(60, splitRegressions),
		);
	}, 20_000);

	test("oversized tails split into bounded settled chunks reassemble to the same logical blocks and code as a single full parse", () => {
		const options = { maxTailChars: 256, maxTailBytes: 512 };
		const longParagraph = fc
			.array(inlineLine, { minLength: 20, maxLength: 60 })
			.map((lines) => lines.join(" "));
		const longFence = fc
			.tuple(fenceLang, fc.array(codeLine, { minLength: 40, maxLength: 120 }), fc.boolean())
			.map(([lang, lines, closed]) =>
				[`\`\`\`${lang}`, ...lines, ...(closed ? ["```"] : [])].join("\n"),
			);
		const longQuote = fc
			.array(inlineLine, { minLength: 20, maxLength: 50 })
			.map((lines) => lines.map((line) => `> ${line}`).join("\n"));
		const longMath = fc
			.array(fc.constantFrom("x^2", "+ y_1", "\\frac{a}{b}", "= 0"), {
				minLength: 60,
				maxLength: 160,
			})
			.map((parts) => ["$$", parts.join(" "), "$$"].join("\n"));
		const bigDoc = fc
			.array(fc.oneof(longParagraph, longFence, longQuote, longMath, block), {
				minLength: 1,
				maxLength: 4,
			})
			.map((parts) => parts.join("\n\n"));
		const bigChunked = bigDoc.chain((doc) =>
			fc
				.uniqueArray(fc.integer({ min: 1, max: Math.max(1, doc.length - 1) }), {
					maxLength: Math.min(64, doc.length),
				})
				.map((cuts) => splitAt(doc, cuts)),
		);
		const logicalBlocks = (snapshot: IncrementalMarkdownSnapshot) => {
			const groups: { kind: string; start: number; end: number; raw: string; code: string }[] = [];
			for (const b of snapshot.blocks) {
				const code = b.kind === "code_fence" ? b.code : "";
				const last = groups[groups.length - 1];
				if (b.chunkIndex > 0 && last !== undefined && last.kind === b.kind) {
					last.end = b.utf16End;
					last.raw += b.raw;
					last.code += code;
				} else {
					groups.push({ kind: b.kind, start: b.utf16Start, end: b.utf16End, raw: b.raw, code });
				}
			}
			return groups;
		};
		fc.assert(
			fc.property(bigChunked, ({ doc, chunks }) => {
				const parser = createIncrementalMarkdownParser(options);
				for (const chunk of chunks) parser.append(chunk);
				const streamed = parser.finalize();
				const oneShot = parseMarkdown(doc, options);
				streamed.blocks.forEach((b, i) => {
					expect(b.raw).toBe(doc.slice(b.utf16Start, b.utf16End));
					if ((streamed.blocks[i + 1]?.chunkIndex ?? 0) > 0) {
						expect(b.raw.length).toBeLessThanOrEqual(options.maxTailChars);
					}
				});
				for (let i = 1; i < streamed.blocks.length; i += 1) {
					expect(streamed.blocks[i]?.utf16Start ?? 0).toBeGreaterThanOrEqual(
						streamed.blocks[i - 1]?.utf16End ?? 0,
					);
				}
				expect(logicalBlocks(streamed)).toEqual(logicalBlocks(oneShot));
				expect(normalizeSnapshot(streamed)).toEqual(normalizeSnapshot(oneShot));
			}),
			params(150),
		);
	});

	test("paragraphs past the 20,000-character split bound with inline math stream to the same final blocks as a one-shot parse", () => {
		const filler = fc.constantFrom("lorem", "ipsum", "dolor", "日本語", "😀", "naïve", "x");
		const mathAtom = fc.oneof(
			fc.constantFrom("$x^2$", "$a_b$", "$\\frac{a}{b}$", "$e^{i\\pi}$"),
			fc
				.integer({ min: 4, max: 80 })
				.map((terms) => `$a${Array.from({ length: terms }, (_, i) => `+c_${i}`).join("")}$`),
			fc.integer({ min: 4, max: 60 }).map((terms) => `$a ${"+ c ".repeat(terms)}$`),
		);
		const runOf = (length: number) =>
			fc
				.array(fc.oneof({ weight: 12, arbitrary: filler }, { weight: 1, arbitrary: mathAtom }), {
					minLength: length,
					maxLength: length,
				})
				.map((atoms) => atoms.join(" "));
		const longMathParagraph = fc
			.tuple(
				fc.integer({ min: 19_900, max: 30_000 }),
				fc.array(mathAtom, { minLength: 1, maxLength: 4 }),
				fc.integer({ min: 1, max: 400 }),
			)
			.chain(([target, seam, after]) =>
				runOf(Math.ceil(target / 6)).map((body) => {
					const head = body.slice(0, Math.min(body.length, target - 60));
					return `${head} ${seam.join(" ")} ${"z ".repeat(after)}end`;
				}),
			);
		const doc = fc
			.tuple(
				fc.option(block, { nil: undefined }),
				longMathParagraph,
				fc.option(longMathParagraph, { nil: undefined }),
				fc.option(block, { nil: undefined }),
				fc.constantFrom("\n\n", "\n# heading\n", "\n"),
			)
			.map(([before, first, second, after, sep]) =>
				[before, first, second, after].filter((part) => part !== undefined).join(sep),
			);
		const longChunked = doc.chain((text) =>
			fc.oneof(
				{
					weight: 4,
					arbitrary: fc
						.uniqueArray(fc.integer({ min: 1, max: text.length - 1 }), { maxLength: 48 })
						.map((cuts) => splitAt(text, cuts)),
				},
				{
					weight: 1,
					arbitrary: fc.integer({ min: 1, max: 13 }).map((step) =>
						splitAt(
							text,
							Array.from({ length: Math.floor(text.length / step) }, (_, i) => (i + 1) * step),
						),
					),
				},
			),
		);
		const words: string[] = [];
		for (let i = 0; words.join(" ").length < 19_990; i += 1) words.push(`w${i}`);
		const seamDoc = `${words.join(" ")} $a+b ${"+ c ".repeat(30)}$ tail ${"z ".repeat(3000)}end`;
		const seamRegression = splitAt(
			seamDoc,
			Array.from({ length: Math.floor(seamDoc.length / 7) }, (_, i) => (i + 1) * 7),
		);
		let splitRuns = 0;
		fc.assert(
			fc.property(longChunked, ({ doc: text, chunks }) => {
				const { final } = streamChunks(chunks);
				const oneShot = parseMarkdown(text);
				if (final.blocks.some((b) => b.chunkIndex > 0)) splitRuns += 1;
				expect(final.blocks.every((b) => b.settled)).toBe(true);
				final.blocks.forEach((b, i) => {
					expect(b.raw).toBe(text.slice(b.utf16Start, b.utf16End));
					if ((final.blocks[i + 1]?.chunkIndex ?? 0) > 0) {
						expect(b.raw.length).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_CHARS);
					}
				});
				expect(new Set(final.blocks.map((b) => b.id)).size).toBe(final.blocks.length);
				expect(normalizeSnapshot(final)).toEqual(normalizeSnapshot(oneShot));
				expect(markdownSnapshotToPlainText(final)).toBe(markdownToPlainText(text));
			}),
			{ ...params(25), examples: [[seamRegression]] },
		);
		expect(splitRuns).toBeGreaterThan(0);
	}, 60_000);

	test("highlighted and plain code fence render paths show the same code text", async () => {
		await loadShikiHighlighter();
		const lang = fc.constantFrom("typescript", "javascript", "json", "bash", "css", "html");
		await fc.assert(
			fc.asyncProperty(
				lang,
				fc.array(codeLine, { minLength: 1, maxLength: 6 }),
				fc.constantFrom("\n", "\r\n"),
				async (language, lines, eol) => {
					const code = lines.join(eol);
					const doc = [`\`\`\`\`${language}`, code, "````", ""].join(eol);
					const snapshot = parseMarkdown(doc);
					const fence = snapshot.blocks[0];
					expect(fence?.kind).toBe("code_fence");
					if (fence?.kind !== "code_fence") return;
					const blockCode = fence.code;
					const shiki = await highlightCode(blockCode, language, "dark");
					expect(shiki.engine).toBe(blockCode.length > 0 ? "shiki" : "fallback");
					const fallback = fallbackHighlightCode(blockCode, language, "dark");
					const plainHtml = await renderToHtmlString((h) =>
						MarkdownView(h, {
							snapshot: parseMarkdown([`\`\`\`\`\``, code, "`````", ""].join(eol)),
						}),
					);
					const shikiHtml = await renderToHtmlString((h) =>
						MarkdownView(h, { snapshot, highlightedBlocks: { [fence.id]: shiki } }),
					);
					const fallbackHtml = await renderToHtmlString((h) =>
						MarkdownView(h, { snapshot, highlightedBlocks: { [fence.id]: fallback } }),
					);
					const visible = blockCode.replace(/\r\n/g, "\n");
					expect(codeTexts(plainHtml).map((t) => t.replace(/\r\n/g, "\n"))).toEqual([visible]);
					expect(codeTexts(shikiHtml)).toEqual([visible]);
					expect(codeTexts(fallbackHtml)).toEqual([visible]);
				},
			),
			params(80),
		);
	}, 20_000);
});
