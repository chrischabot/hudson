import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import type { InteractionView, QueuedInput, TranscriptRow } from "@hudson/shared/conversation";
import { createConnectedViewerHost, type UiNode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { Window } from "happy-dom";
import {
	ArtifactViewer,
	answerTextFromRows,
	applyCompletionSelection,
	BrowserFrameViewer,
	buildArtifactSrcdoc,
	CodeViewer,
	ComposerSurface,
	ConversationRowView,
	classifyComposerPaste,
	clearMarkdownParserCache,
	createBrowserFrameController,
	createDiffViewerController,
	createHtmlRenderController,
	createIncrementalMarkdownParser,
	createMcpAppController,
	createPdfViewerController,
	createTerminalViewerController,
	createViewerResourceTracker,
	DiffViewer,
	detectCompletionTrigger,
	diffLines,
	evaluateComposerKeydown,
	filterCompletionItems,
	formatMinorUnits,
	getCurrencyMinorUnitDecimals,
	HTML_RENDER_STRICT_CSP,
	HtmlRenderFrame,
	highlightCode,
	IncrementalMarkdownParser,
	InteractionCardView,
	isImeKeyEvent,
	loadPdfJs,
	MAX_UNCLOSED_TAIL_BYTES,
	MAX_UNCLOSED_TAIL_CHARS,
	MarkdownView,
	McpAppViewer,
	markdownSnapshotToPlainText,
	maskPaymentInstrument,
	nextCompletionIndex,
	type ObjectUrlApi,
	type OwnerAcceptanceStatus,
	type PdfDocumentLike,
	PdfViewer,
	PlanCardView,
	parseMarkdown,
	ReportCardView,
	renderMath,
	renderMermaid,
	resolveCachedMarkdownSnapshot,
	resolveEffectiveWhenBusy,
	sanitizeHtml,
	sanitizeHtmlSync,
	sanitizeMarkdownUrl,
	sanitizeMathHtml,
	sanitizeMermaidSvg,
	TerminalViewer,
	ThreadSearchBar,
	ToolStepGroupView,
	utf8ByteLength,
	type XtermLoaderBundle,
} from "../src/index.ts";

const elementsSrcDir = resolve(import.meta.dir, "../src");

const LINEAR_GROWTH_MAX_EXPONENT = 1.5;

function growthExponent(
	work: (size: number) => void,
	small: number,
	large: number,
	rounds: number,
) {
	work(small);
	let bestSmall = Number.POSITIVE_INFINITY;
	let bestLarge = Number.POSITIVE_INFINITY;
	for (let round = 0; round < rounds; round += 1) {
		Bun.gc(true);
		const smallStart = performance.now();
		work(small);
		bestSmall = Math.min(bestSmall, performance.now() - smallStart);
		Bun.gc(true);
		const largeStart = performance.now();
		work(large);
		bestLarge = Math.min(bestLarge, performance.now() - largeStart);
	}
	return Math.log(bestLarge / bestSmall) / Math.log(large / small);
}

function patchHappyDomNodeName(win: Window): void {
	if (!win.document.doctype) {
		win.document.insertBefore(
			win.document.implementation.createDocumentType("html", "", ""),
			win.document.documentElement,
		);
	}
	if (!("compatMode" in win.document)) {
		Object.defineProperty(win.document, "compatMode", { value: "CSS1Compat" });
	}
	const elementDesc = Object.getOwnPropertyDescriptor(win.Element.prototype, "nodeName");
	const elementGetter = elementDesc?.get;
	Object.defineProperty(win.Node.prototype, "nodeName", {
		configurable: true,
		get(this: Node) {
			if (this.nodeType === 1 && elementGetter !== undefined) {
				return elementGetter.call(this);
			}
			switch (this.nodeType) {
				case 2:
				case 10:
					return (this as unknown as { readonly name?: string }).name ?? "";
				case 3:
					return "#text";
				case 4:
					return "#cdata-section";
				case 7:
					return (this as unknown as { readonly target?: string }).target ?? "";
				case 8:
					return "#comment";
				case 9:
					return "#document";
				case 11:
					return "#document-fragment";
				default:
					return (this as { readonly tagName?: string }).tagName ?? "";
			}
		},
	});
	Object.defineProperty(win.HTMLDocument.prototype, "createNodeIterator", {
		configurable: true,
		writable: true,
		value(root: Node, whatToShow = 0xffffffff) {
			let started = false;
			let current: Node | null = null;
			let detachedFollowups: Node[] = [];
			const isUnderRoot = (node: Node | null): boolean => {
				let cursor: Node | null = node;
				while (cursor !== null) {
					if (cursor === root) return true;
					cursor = cursor.parentNode;
				}
				return false;
			};
			const matchesShow = (node: Node): boolean => {
				const mask = 1 << (node.nodeType - 1);
				return (whatToShow & mask) !== 0;
			};
			const nextAfterSubtree = (node: Node): Node | null => {
				let cursor: Node | null = node;
				while (cursor !== null && cursor !== root) {
					if (cursor.nextSibling !== null) return cursor.nextSibling;
					cursor = cursor.parentNode;
				}
				return null;
			};
			const captureFollowups = (node: Node): Node[] => {
				const list: Node[] = [];
				let cursor: Node | null = node;
				while (cursor !== null && cursor !== root) {
					if (cursor.nextSibling !== null) list.push(cursor.nextSibling);
					cursor = cursor.parentNode;
				}
				return list;
			};
			const advanceOne = (): Node | null => {
				if (!started) {
					started = true;
					return root;
				}
				if (current === null) return null;
				if (isUnderRoot(current)) {
					if (current.firstChild !== null) return current.firstChild;
					return nextAfterSubtree(current);
				}
				for (const candidate of detachedFollowups) {
					if (isUnderRoot(candidate)) return candidate;
				}
				return null;
			};
			return {
				nextNode() {
					while (true) {
						const next = advanceOne();
						current = next;
						if (next === null) {
							detachedFollowups = [];
							return null;
						}
						detachedFollowups = captureFollowups(next);
						if (matchesShow(next)) return next;
					}
				},
			};
		},
	});
}

async function withHappyDomAsync<T>(fn: (win: Window, doc: Document) => Promise<T>): Promise<T> {
	const win = new Window({ url: "https://hudson.local/" });
	patchHappyDomNodeName(win);
	const prevWindow = globalThis.window;
	const prevDocument = globalThis.document;
	const prevHTMLElement = globalThis.HTMLElement;
	const prevElement = globalThis.Element;
	const prevNode = globalThis.Node;
	const prevKeyboardEvent = globalThis.KeyboardEvent;
	const prevEvent = globalThis.Event;
	const prevCustomEvent = globalThis.CustomEvent;
	const prevMessageEvent = globalThis.MessageEvent;
	const prevResizeObserver = globalThis.ResizeObserver;
	const prevDOMMatrix = globalThis.DOMMatrix;
	Object.assign(globalThis, {
		window: win,
		document: win.document,
		HTMLElement: win.HTMLElement,
		Element: win.Element,
		Node: win.Node,
		KeyboardEvent: win.KeyboardEvent,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		MessageEvent: win.MessageEvent,
		DOMMatrix: win.DOMMatrix,
	});
	try {
		return await fn(win, win.document as unknown as Document);
	} finally {
		Object.assign(globalThis, {
			window: prevWindow,
			document: prevDocument,
			HTMLElement: prevHTMLElement,
			Element: prevElement,
			Node: prevNode,
			KeyboardEvent: prevKeyboardEvent,
			Event: prevEvent,
			CustomEvent: prevCustomEvent,
			MessageEvent: prevMessageEvent,
			ResizeObserver: prevResizeObserver,
			DOMMatrix: prevDOMMatrix,
		});
		await win.happyDOM.close();
	}
}

let renderHostCounter = 0;

async function renderToHtmlString(
	render: (h: Html.H<string>) => UiNode<string, Scope.Scope>,
): Promise<string> {
	const Host = Html.component({
		name: `ElementsTestHost_${++renderHostCounter}`,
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

describe("@hudson/elements — Incremental Streaming Markdown", () => {
	test("preserves exact object references (===) for settled blocks on tail token appends", () => {
		const parser = createIncrementalMarkdownParser();
		const s1 = parser.append("# Heading One\n\nFirst settled paragraph.\n\nStreaming ");
		expect(s1.settled.length).toBe(2);
		expect(s1.settled[0]?.kind).toBe("heading");
		expect(s1.settled[1]?.kind).toBe("paragraph");
		expect(s1.tail?.kind).toBe("paragraph");

		const headingRef = s1.settled[0];
		const paraRef = s1.settled[1];

		const s2 = parser.append("more ");
		const s3 = parser.append("tokens in the live tail");

		expect(s2.settled[0]).toBe(headingRef);
		expect(s2.settled[1]).toBe(paraRef);
		expect(s3.settled[0]).toBe(headingRef);
		expect(s3.settled[1]).toBe(paraRef);
		expect(s3.tail?.kind).toBe("paragraph");
		expect(s3.tail?.kind === "paragraph" ? s3.tail.text : "").toBe(
			"Streaming more tokens in the live tail",
		);

		const s4 = parser.append("\n\n```ts\nconst x = 1;\n```\n\nNext tail");
		expect(s4.settled[0]).toBe(headingRef);
		expect(s4.settled[1]).toBe(paraRef);
		expect(s4.settled.length).toBe(4);
		expect(s4.settled[3]?.kind).toBe("code_fence");

		const codeRef = s4.settled[3];
		const s5 = parser.append(" extended");
		expect(s5.settled[0]).toBe(headingRef);
		expect(s5.settled[1]).toBe(paraRef);
		expect(s5.settled[3]).toBe(codeRef);
	});

	test("invalidates only dependent settled blocks when a reference link definition arrives later", () => {
		const parser = createIncrementalMarkdownParser();
		const s1 = parser.append("Unrelated intro.\n\nSee [Hudson docs][docs] for details.\n\n");
		const introRef = s1.settled[0];
		const linkParaRef = s1.settled[1];
		expect(s1.settled.length).toBe(2);

		const s2 = parser.append('[docs]: https://hudson.example/docs "Docs"\n');
		expect(s2.settled[0]).toBe(introRef);
		expect(s2.settled[1]).not.toBe(linkParaRef);
		const updated = s2.settled[1];
		expect(updated?.kind).toBe("paragraph");
		if (updated?.kind === "paragraph") {
			const linkInline = updated.inlines.find((n) => n.kind === "link");
			expect(linkInline).toBeDefined();
			if (linkInline?.kind === "link") {
				expect(linkInline.href).toBe("https://hudson.example/docs");
			}
		}
	});

	test("splits oversized unclosed code fences and paragraphs (>20,000 chars / 64 KiB) into bounded settled chunks", () => {
		const parser = createIncrementalMarkdownParser();
		parser.append("```txt\n");
		const line = `${"a".repeat(99)}\n`;
		for (let i = 0; i < 450; i += 1) {
			parser.append(line);
		}
		const snap = parser.snapshot();
		expect(snap.settled.length).toBeGreaterThanOrEqual(2);
		for (let i = 0; i < snap.settled.length; i += 1) {
			const chunk = snap.settled[i];
			expect(chunk?.kind).toBe("code_fence");
			expect(chunk?.chunkIndex).toBe(i);
			expect(chunk?.raw.length).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_CHARS);
			expect(utf8ByteLength(chunk?.raw ?? "")).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_BYTES);
			if (i > 0) {
				expect(chunk?.utf16Start).toBe(snap.settled[i - 1]?.utf16End);
			}
		}
		const firstChunkRef = snap.settled[0];
		const afterMore = parser.append("final line inside open fence");
		expect(afterMore.settled[0]).toBe(firstChunkRef);
		expect(afterMore.tail?.chunkIndex).toBe(afterMore.settled.length);

		const multibyteParser = createIncrementalMarkdownParser();
		const emojiChunk = "🚀".repeat(18_000);
		multibyteParser.append(emojiChunk);
		const multiSnap = multibyteParser.snapshot();
		expect(multiSnap.settled.length).toBeGreaterThanOrEqual(1);
		for (const block of multiSnap.settled) {
			expect(utf8ByteLength(block.raw)).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_BYTES);
			const lastCode = block.raw.charCodeAt(block.raw.length - 1);
			expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
		}
	});

	test("strips XSS vectors synchronously and via lazy DOMPurify", async () => {
		const dirty = [
			`<div onclick="alert(1)"><script>alert("xss")</script>`,
			`<img src="x" onerror="fetch('https://evil.example')">`,
			`<a href="javascript:alert(2)">click</a>`,
			`<iframe srcdoc="<script>evil()</script>"></iframe>`,
			`<p>Safe text</p></div>`,
		].join("");

		const syncClean = sanitizeHtmlSync(dirty);
		expect(syncClean).not.toContain("<script");
		expect(syncClean).not.toContain("onerror");
		expect(syncClean).not.toContain("onclick");
		expect(syncClean).not.toContain("javascript:");
		expect(syncClean).not.toContain("<iframe");
		expect(syncClean).not.toContain("srcdoc");
		expect(syncClean).toContain("Safe text");

		await withHappyDomAsync(async () => {
			const asyncClean = await sanitizeHtml(dirty);
			expect(asyncClean).not.toContain("<script");
			expect(asyncClean).not.toContain("onerror");
			expect(asyncClean).not.toContain("onclick");
			expect(asyncClean).not.toContain("javascript:");
			expect(asyncClean).toContain("Safe text");
		});
	});

	test("parses GFM tables, lists, fences, math, mermaid, and renders via MarkdownView", async () => {
		const md = [
			"## Report",
			"",
			"- [x] Done task",
			"- [ ] Open task",
			"",
			"| Name | Count |",
			"| :--- | ---: |",
			"| Alpha | 42 |",
			"",
			"```ts",
			"const answer = 42;",
			"```",
			"",
			"$$",
			"E = mc^2",
			"$$",
			"",
			"```mermaid",
			"graph TD; A-->B;",
			"```",
			"",
			"---",
		].join("\n");

		const snap = parseMarkdown(md);
		const kinds = snap.blocks.map((b) => b.kind);
		expect(kinds).toEqual([
			"heading",
			"list",
			"table",
			"code_fence",
			"math_block",
			"mermaid_block",
			"thematic_break",
		]);

		const html = await renderToHtmlString((h) =>
			MarkdownView(h, { snapshot: snap, theme: "dark" }),
		);
		expect(html).toContain('data-slot="md-table"');
		expect(html).toContain('data-slot="md-code-fence"');
		expect(html).toContain('data-slot="md-math-block"');
		expect(html).toContain('data-slot="md-mermaid-block"');

		const hl1 = await highlightCode("const answer = 42;", "ts", "dark");
		const hl2 = await highlightCode("const answer = 42;", "ts", "dark");
		expect(hl1).toBe(hl2);

		const mathOut = await renderMath("E = mc^2", true);
		expect(mathOut.html.length).toBeGreaterThan(0);

		const mermaidOut = await renderMermaid("graph TD; A-->B;", "test-mermaid-1");
		expect(mermaidOut.svg.length).toBeGreaterThan(0);
	});
});

describe("@hudson/elements — Conversation Rows, Steps, Plans, Reports & Interactions", () => {
	test("renders conversation rows and extracts canonical answerTextFromRows in order", async () => {
		const rows: TranscriptRow[] = [
			{
				kind: "day-divider",
				key: "day:2026-12-02",
				turn: null,
				at: 1000,
				dayKey: "2026-12-02",
				label: "Today",
			},
			{
				kind: "user",
				key: "u-1",
				turn: "t-1",
				at: 1001,
				author: { kind: "owner", deviceId: "dev-1", deviceName: "MacBook" },
				text: "Summarize the deploy status.",
				attachments: [],
				status: "placed",
				delivery: "start",
				anchor: true,
			},
			{
				kind: "tool-group",
				key: "tg-1",
				turn: "t-1",
				at: 1002,
				groupId: "grp-1",
				collapsed: false,
				activeCount: 0,
				errorCount: 0,
				orphan: true,
				steps: [
					{
						kind: "tool",
						key: "step-1",
						callId: "call-1",
						name: "shell",
						family: "shell",
						title: "Check cluster health",
						state: "output-available",
						input: { cmd: "status" },
						inputComplete: true,
						durationMs: 1250,
						result: {
							text: "x".repeat(500),
							images: [],
							isError: false,
							details: { exitCode: 0, stderr: "warn: minor", diff: "+ok\n-old" },
						},
					},
				],
			},
			{
				kind: "response",
				key: "r-1",
				turn: "t-1",
				at: 1003,
				streaming: false,
				model: "gpt-5",
				final: true,
				blocks: [
					{
						kind: "text",
						key: "b-1",
						markdown: "**All services** are healthy.",
						state: "done",
					},
				],
				suggestedReplies: ["Show logs", "Run smoke test"],
				stop: { kind: "length", text: "Hit output limit", canContinue: true },
				footer: {
					copyText: "All services are healthy.",
					sources: [{ id: "s1", url: "https://status.example", host: "status.example" }],
					files: [{ path: "deploy.yaml", status: "modified", additions: 2, deletions: 1 }],
					canRetry: true,
					canFork: true,
					canRewind: true,
				},
			},
			{
				kind: "unread-marker",
				key: "unread:1",
				turn: null,
				at: 1004,
				unreadCount: 2,
			},
			{
				kind: "notice",
				key: "n-fork",
				turn: "t-1",
				at: 1005,
				noticeKind: "fork",
				tone: "info",
				text: "Forked from main thread",
			},
		];

		expect(answerTextFromRows(rows)).toBe(
			"Summarize the deploy status.\n\nAll services are healthy.",
		);
		expect(answerTextFromRows(rows, { includeUser: false })).toBe("All services are healthy.");

		const rendered = await renderToHtmlString((h) =>
			h.div.children(
				rows.map((row) =>
					ConversationRowView(h, {
						row,
						callbacks: {
							onContinue: (k) => `continue:${k}`,
							onCopyAnswer: (k) => `copy:${k}`,
							onRegenerate: (k) => `regen:${k}`,
							onFork: (k) => `fork:${k}`,
							onRewind: (k) => `rewind:${k}`,
						},
					}),
				),
			),
		);
		expect(rendered).toContain('data-slot="day-divider"');
		expect(rendered).toContain('data-slot="unread-marker"');
		expect(rendered).toContain('data-orphan="true"');
		expect(rendered).not.toContain("Exit code 0");
		expect(rendered).toContain("1.3s");
		expect(rendered).toContain("Show more");
		expect(rendered).toContain('data-slot="tool-step-inline-diff"');
		expect(rendered).toContain("Continue");
		expect(rendered).toContain("Regenerate");
		expect(rendered).toContain("Fork");
		expect(rendered).toContain("Rewind");
		expect(rendered).toContain('data-notice-kind="fork"');
	});

	test("renders PlanCardView, ReportCardView (all 5 acceptance states), and Salver InteractionCardView", async () => {
		const planHtml = await renderToHtmlString((h) =>
			PlanCardView(h, {
				planId: "plan-1",
				revision: 3,
				title: "Rollout Plan",
				steps: [
					{ id: "s1", title: "Build artifact", status: "completed" },
					{ id: "s2", title: "Canary deploy", status: "in_progress" },
					{ id: "s3", title: "Promote", status: "pending" },
					{ id: "s4", title: "Sign-off", status: "blocked" },
				],
				assumptions: ["Traffic under 10k RPS"],
			}),
		);
		expect(planHtml).toContain('data-step-status="completed"');
		expect(planHtml).toContain('data-step-status="in_progress"');
		expect(planHtml).toContain('data-step-status="blocked"');
		expect(planHtml).toContain("Traffic under 10k RPS");
		expect(planHtml).toContain("Request changes");

		const statuses: OwnerAcceptanceStatus[] = [
			"delivered",
			"stale_acceptance",
			"already_accepted",
			"queued",
			"failed",
		];
		for (const status of statuses) {
			const html = await renderToHtmlString((h) =>
				ReportCardView(h, {
					reportId: `rep-${status}`,
					title: "Verification Report",
					summary: "Checks complete",
					verificationStatus: "verified",
					acceptanceStatus: status,
					evidence: [{ id: "ev-1", label: "Suite passed", kind: "test", status: "passed" }],
					onAccept: (id) => id,
				}),
			);
			expect(html).toContain("Suite passed");
			if (status === "stale_acceptance") {
				expect(html).toContain('data-slot="report-stale-warning"');
			}
		}

		expect(formatMinorUnits(1999, "USD")).toBe("$19.99");
		expect(formatMinorUnits(500, "JPY")).toBe("¥500");
		expect(formatMinorUnits(2550, "EUR")).toBe("€25.50");
		expect(maskPaymentInstrument("Visa", "4111111111114242")).toBe("Visa •••• 4242");

		const approvalInteraction: InteractionView = {
			id: "int-pay-1",
			threadId: "thr-1",
			kind: "approval",
			status: "open",
			revision: 1,
			audience: "owner",
			canAnswer: true,
			wait: true,
			urgency: "blocking",
			createdAt: 1000,
			title: "Approve domain renewal",
			payloadDigest: "sha256:abc",
			decision: {
				category: "owner_limit",
				limit: { name: "Single charge", value: "$10.00", stopped: "Charge is $19.99" },
			},
			confirm: {
				why: "payment",
				reason: "Annual domain renewal",
				title: "Renew domain",
				fields: [{ label: "Domain", value: "hudson.dev" }],
				allowAlways: { label: "Allow renewals" },
			},
		};

		const payHtml = await renderToHtmlString((h) =>
			InteractionCardView(h, {
				interaction: approvalInteraction,
				payment: {
					merchant: "Cloudflare Registrar",
					amountMinor: 1999,
					currency: "USD",
					instrumentBrand: "Visa",
					instrumentLast4: "4242",
					items: [{ title: "hudson.dev (1 yr)", quantity: 1 }],
				},
			}),
		);
		expect(payHtml).toContain('data-surface="salver"');
		expect(payHtml).toContain('data-payment-class="D"');
		expect(payHtml).toContain("Visa •••• 4242");
		expect(payHtml).toContain("$19.99");
		expect(payHtml).toContain("Override owner limit");
		expect(payHtml).toContain("Allow renewals");

		const credHtml = await renderToHtmlString((h) =>
			InteractionCardView(h, {
				interaction: { ...approvalInteraction, id: "int-cred-1", title: "Sign in required" },
				credentialHandoff: {
					service: "GitHub",
					domain: "github.com",
					reason: "MFA session expired",
				},
			}),
		);
		expect(credHtml).toContain('data-slot="credential-handoff-card"');
		expect(credHtml).toContain("Open direct sign-in");

		const moveHtml = await renderToHtmlString((h) =>
			InteractionCardView(h, {
				interaction: { ...approvalInteraction, id: "int-move-1", title: "Move thread" },
				moveHandoff: {
					fromHost: "mac-studio",
					toHost: "linux-dev",
					threadTitle: "Release pipeline",
					lostEffects: ["Local terminal session"],
				},
			}),
		);
		expect(moveHtml).toContain('data-slot="move-handoff-card"');
		expect(moveHtml).toContain("Confirm move");
	});

	test.each([1, 2])(
		"a projected tool result expands and collapses with the window ending at entry %i",
		async (endId) => {
			const { buildRowsWindowed, TwoSidedDepIndex } = createRequire(
				new URL("../../client/package.json", import.meta.url),
			)("@hudson/client/projection");
			const full = "0123456789".repeat(3794);
			const preview = `${full.slice(0, 400)}\n…`;
			const entries = [
				{
					entryId: 1,
					createdAt: 1,
					kind: "tool_call",
					callId: "build",
					toolName: "build",
					input: {},
				},
				{
					entryId: 2,
					createdAt: 2,
					kind: "tool_result",
					callId: "build",
					ok: true,
					summary: "Build complete",
					output: full,
				},
			];
			const index = new TwoSidedDepIndex({ conversationId: "build", historyGeneration: 1 });
			index.ingest(entries);
			const rows: readonly TranscriptRow[] = buildRowsWindowed(
				entries.slice(0, endId),
				index.summarizeWindow(1, endId),
			);
			const Transcript = Html.component({
				name: "ToolOutputTranscript",
				model: Schema.Null,
				message: Schema.Never,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) => h.div.children(rows.map((row) => ConversationRowView(h, { row }))),
			});
			await withHappyDomAsync(async (win, doc) => {
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(Transcript, {}, doc.body);
						const settled = Effect.promise(() => win.happyDOM.waitUntilComplete());
						yield* settled;
						const output = () =>
							doc.querySelector('[data-slot="tool-step-stdout"] pre')?.textContent;
						const button = () =>
							doc.querySelector<HTMLButtonElement>('[data-slot="tool-step-output"] button');
						expect(output()).toBe(preview);
						expect(button()?.textContent).toBe("Show more");
						button()?.click();
						yield* settled;
						expect(output()).toBe(full);
						expect(button()?.textContent).toBe("Show less");
						button()?.click();
						yield* settled;
						expect(output()).toBe(preview);
						expect(button()?.getAttribute("aria-expanded")).toBe("false");
					}).pipe(Effect.scoped),
				);
			});
		},
	);

	test("a phone reader scrolls a long diff inside the code fence without widening the transcript", async () => {
		const line = `+${"0123456789".repeat(160)}`;
		const snapshot = parseMarkdown(["```diff", line, "```"].join("\n"));
		const html = await renderToHtmlString((h) => MarkdownView(h, { snapshot, theme: "light" }));
		const css = await Bun.file(
			new URL(import.meta.resolve("@hudson/ui/styles/globals.css")),
		).text();
		using view = new Bun.WebView({
			backend: process.platform === "darwin" ? "webkit" : "chrome",
			width: 390,
			height: 844,
		});
		await view.navigate(
			`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><style>${css}</style><main style="display:flex"><article>${html}</article></main>`)}`,
		);
		const measured = await view.evaluate(`(() => {
			const main = document.querySelector("main");
			const code = main.querySelector('[data-slot="md-code-pre"]');
			code.scrollLeft = code.scrollWidth;
			return {
				viewWidth: innerWidth, pageWidth: document.documentElement.scrollWidth,
				fits: code.getBoundingClientRect().right <= main.getBoundingClientRect().right,
				scrolled: code.scrollLeft > 0, text: code.textContent
			};
		})()`);
		expect(measured).toEqual({
			viewWidth: 390,
			pageWidth: 390,
			fits: true,
			scrolled: true,
			text: line,
		});
	});

	test("ToolStepGroupView toggles collapse state and displays running indicator", async () => {
		const html = await renderToHtmlString((h) =>
			ToolStepGroupView(h, {
				groupId: "g-live",
				collapsed: true,
				steps: [
					{
						kind: "tool",
						key: "t-live",
						callId: "c-live",
						name: "build",
						family: "shell",
						state: "running",
						input: {},
						inputComplete: true,
					},
				],
			}),
		);
		expect(html).toContain('data-collapsed="true"');
		expect(html).toContain('data-running="true"');
		expect(html).toContain("Running (1)");
	});
});

describe("@hudson/elements — ComposerSurface", () => {
	test("suppresses Enter submit during IME composition (keyCode 229 & isComposing)", () => {
		expect(isImeKeyEvent({ key: "Enter", keyCode: 229 })).toBe(true);
		expect(isImeKeyEvent({ key: "Enter", isComposing: true })).toBe(true);
		expect(isImeKeyEvent({ key: "Enter", composing: true })).toBe(true);
		expect(isImeKeyEvent({ key: "Process" })).toBe(true);

		expect(
			evaluateComposerKeydown(
				{ key: "Enter", keyCode: 229 },
				{ menuOpen: false, menuItemCount: 0, canSubmit: true },
			),
		).toBe("suppress-ime");
		expect(
			evaluateComposerKeydown(
				{ key: "Enter", isComposing: true },
				{ menuOpen: false, menuItemCount: 0, canSubmit: true },
			),
		).toBe("suppress-ime");
		expect(
			evaluateComposerKeydown(
				{ key: "Enter", shift: false },
				{ menuOpen: false, menuItemCount: 0, canSubmit: true },
			),
		).toBe("submit");
		expect(
			evaluateComposerKeydown(
				{ key: "Enter", shift: true },
				{ menuOpen: false, menuItemCount: 0, canSubmit: true },
			),
		).toBe("newline");
	});

	test("handles @ mention / / command / skill completion precedence, local fallback, and caret preservation", () => {
		const mentionTrigger = detectCompletionTrigger("Ask @chi", 8);
		expect(mentionTrigger).toEqual({ kind: "mention", query: "chi", start: 4, end: 8 });

		const cmdTrigger = detectCompletionTrigger("/dep", 4);
		expect(cmdTrigger).toEqual({ kind: "command", query: "dep", start: 0, end: 4 });

		const fallbackItems = [
			{
				id: "m1",
				kind: "mention" as const,
				label: "chief",
				insertText: "@chief",
				source: "local" as const,
			},
			{
				id: "c1",
				kind: "command" as const,
				label: "/deploy",
				insertText: "/deploy",
				source: "local" as const,
			},
		];
		const filtered = filterCompletionItems([], mentionTrigger, fallbackItems);
		expect(filtered.length).toBe(1);
		expect(filtered[0]?.id).toBe("m1");

		expect(
			evaluateComposerKeydown(
				{ key: "Enter" },
				{ menuOpen: true, menuItemCount: 2, canSubmit: true },
			),
		).toBe("menu-accept");
		expect(
			evaluateComposerKeydown(
				{ key: "Tab" },
				{ menuOpen: true, menuItemCount: 2, canSubmit: true },
			),
		).toBe("menu-accept");
		expect(
			evaluateComposerKeydown(
				{ key: "Escape" },
				{ menuOpen: true, menuItemCount: 2, canSubmit: true },
			),
		).toBe("menu-dismiss");
		expect(nextCompletionIndex(0, 3, "prev")).toBe(2);
		expect(nextCompletionIndex(2, 3, "next")).toBe(0);

		const chosenItem = filtered[0];
		expect(mentionTrigger).not.toBeNull();
		expect(chosenItem).toBeDefined();
		if (mentionTrigger !== null && chosenItem !== undefined) {
			const applied = applyCompletionSelection("Ask @chi please", 8, mentionTrigger, chosenItem);
			expect(applied.value).toBe("Ask @chief please");
			expect(applied.caret).toBe(10);
		}
	});

	test("classifies paste, enforces followUp on image attachment, renders evicted chips, drop overlay, queue, and voice consent", async () => {
		const textPaste = classifyComposerPaste({ text: "hello", files: [] });
		expect(textPaste).toEqual({ kind: "text", text: "hello" });

		const fakeImg = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
		const filePaste = classifyComposerPaste({ text: "", files: [fakeImg] });
		expect(filePaste.kind).toBe("files");
		if (filePaste.kind === "files") {
			expect(filePaste.hasImage).toBe(true);
		}

		const imageAttachment = {
			id: "att-img",
			name: "diagram.png",
			mediaType: "image/png",
			size: 2048,
			role: "image" as const,
			state: "done" as const,
		};
		const evictedAttachment = {
			id: "att-old",
			name: "notes.pdf",
			mediaType: "application/pdf",
			size: 4096,
			role: "file" as const,
			state: "error" as const,
			evicted: true,
		};
		expect(resolveEffectiveWhenBusy("steer", [imageAttachment])).toBe("followUp");
		expect(resolveEffectiveWhenBusy("steer", [evictedAttachment])).toBe("steer");

		const queued: QueuedInput[] = [
			{
				requestId: "q-1",
				author: { kind: "owner", deviceId: "dev-1" },
				text: "Check staging metrics next",
				at: 2000,
				status: "queued",
				mode: "followUp",
				attachments: [],
			},
		];

		const html = await renderToHtmlString((h) =>
			ComposerSurface(h, {
				value: "Review this screenshot",
				busy: true,
				whenBusy: "steer",
				dropActive: true,
				attachments: [imageAttachment, evictedAttachment],
				queuedInputs: queued,
				voice: {
					supported: true,
					recording: false,
					cloudConsent: "cloud-required",
					autoStopReason: "Auto-stops after 60s silence",
				},
				onGrantVoiceCloudConsent: "grant",
			}),
		);

		expect(html).toContain('data-drop-active="true"');
		expect(html).toContain('data-when-busy="followUp"');
		expect(html).toContain('data-locked-reason="image-attachment"');
		expect(html).toContain("Attach again");
		expect(html).toContain("Send now");
		expect(html).toContain("Withdraw");
		expect(html).toContain('data-cloud-consent="cloud-required"');
		expect(html).toContain('aria-label="Start dictation"');
		expect(html).not.toContain("Cloud consent needed");
		expect(html).not.toContain("Allow cloud STT");
	});
});

describe("@hudson/elements — Scoped Imperative Viewers & Leak Checks", () => {
	test("BrowserFrameViewer decodes binary JPEG via createImageBitmap AND HTMLImageElement fallback, coalesces frames, and leaks 0 object URLs", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			let bitmapClosedCount = 0;
			let resolveFirstBitmap!: (bmp: { width: number; height: number; close: () => void }) => void;
			let bitmapCalls = 0;
			const drawnSequences: number[] = [];

			const canvas = doc.createElement("canvas");
			const bitmapController = createBrowserFrameController({
				viewerId: "bf-bitmap",
				canvas,
				createImageBitmapFn: () => {
					bitmapCalls += 1;
					if (bitmapCalls === 1) {
						return new Promise((resolve) => {
							resolveFirstBitmap = resolve;
						});
					}
					return Promise.resolve({
						width: 1280,
						height: 720,
						close: () => {
							bitmapClosedCount += 1;
						},
					});
				},
				createOffscreenCanvasFn: null,
				onFrameDrawn: (frame) => {
					drawnSequences.push(frame.sequence);
				},
			});

			const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
			const p1 = bitmapController.submitFrame(jpeg, "image/jpeg");
			const p2 = bitmapController.submitFrame(jpeg, "image/jpeg");
			const p3 = bitmapController.submitFrame(jpeg, "image/jpeg");
			resolveFirstBitmap({
				width: 640,
				height: 480,
				close: () => {
					bitmapClosedCount += 1;
				},
			});
			await Promise.all([p1, p2, p3]);

			const bStats = bitmapController.getStats();
			expect(bStats.submittedFrames).toBe(3);
			expect(bStats.coalescedDrops).toBe(1);
			expect(bStats.decodedFrames).toBe(2);
			expect(bStats.lastDecodePath).toBe("image-bitmap");
			expect(drawnSequences).toEqual([1, 3]);
			expect(bitmapClosedCount).toBe(2);
			expect(bitmapController.dispose()).toBe(true);
			expect(bitmapController.dispose()).toBe(false);

			let urlCounter = 0;
			const activeUrls = new Set<string>();
			const fakeUrlApi: ObjectUrlApi = {
				createObjectURL: () => {
					const u = `blob:hudson-test-${++urlCounter}`;
					activeUrls.add(u);
					return u;
				},
				revokeObjectURL: (u) => {
					activeUrls.delete(u);
				},
			};

			const fallbackController = createBrowserFrameController({
				viewerId: "bf-fallback",
				canvas: doc.createElement("canvas"),
				urlApi: fakeUrlApi,
				createImageBitmapFn: null,
				createOffscreenCanvasFn: null,
				createImageElementFn: () => {
					const fakeImg = {
						naturalWidth: 800,
						naturalHeight: 600,
						width: 800,
						height: 600,
						onload: null as (() => void) | null,
						onerror: null as (() => void) | null,
						set src(_val: string) {
							queueMicrotask(() => {
								this.onload?.();
							});
						},
					};
					return fakeImg as unknown as HTMLImageElement;
				},
			});

			await fallbackController.submitFrame(jpeg, "image/jpeg");
			await fallbackController.submitFrame(jpeg, "image/jpeg");
			const fStats = fallbackController.getStats();
			expect(fStats.lastDecodePath).toBe("html-image-fallback");
			expect(fStats.decodedFrames).toBe(2);
			expect(fStats.createdObjectUrls).toBe(2);
			expect(fStats.revokedObjectUrls).toBe(2);
			expect(fStats.activeObjectUrls).toBe(0);
			expect(activeUrls.size).toBe(0);
			expect(fallbackController.dispose()).toBe(true);

			const viewHtml = await renderToHtmlString((h) =>
				BrowserFrameViewer(h, {
					viewerId: "bf-view",
					url: "https://hudson.local/preview",
					width: 1280,
					height: 720,
				}),
			);
			expect(viewHtml).toContain('data-slot="browser-frame-canvas"');
		});
	});

	test("PdfViewer aborts superseded page/zoom renders immediately with zero out-of-order commits", async () => {
		let cancelledTasks = 0;
		const resolvers: Array<() => void> = [];
		const fakeDoc: PdfDocumentLike = {
			numPages: 10,
			getPage: async () => ({
				getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
				render: ({ signal }) => {
					let rejectFn!: (err: Error) => void;
					const promise = new Promise<void>((resolve, reject) => {
						rejectFn = reject;
						resolvers.push(resolve);
						signal?.addEventListener("abort", () => {
							reject(new Error("aborted"));
						});
					});
					return {
						promise,
						cancel: () => {
							cancelledTasks += 1;
							rejectFn(new Error("cancelled"));
						},
					};
				},
			}),
		};

		const ctrl = createPdfViewerController({ viewerId: "pdf-1", initialPage: 1, initialZoom: 1 });
		ctrl.setDocument(fakeDoc);

		const r1 = ctrl.setPage(2);
		await Promise.resolve();
		const r2 = ctrl.setZoom(1.5);
		await Promise.resolve();
		const r3 = ctrl.setPage(5);
		await Promise.resolve();

		for (const fn of resolvers) fn();
		const [ok1, ok2, ok3] = await Promise.all([r1, r2, r3]);

		expect(ok1).toBe(false);
		expect(ok2).toBe(false);
		expect(ok3).toBe(true);
		expect(cancelledTasks).toBeGreaterThanOrEqual(2);
		const stats = ctrl.getStats();
		expect(stats.abortedRenders).toBe(2);
		expect(stats.completedRenders).toBe(1);
		expect(stats.committedHistory).toEqual([{ page: 5, zoom: 1.5 }]);
		expect(ctrl.dispose()).toBe(true);
		expect(ctrl.getResourceStats().activeAbortControllers).toBe(0);

		const pdfHtml = await renderToHtmlString((h) =>
			PdfViewer(h, { viewerId: "pdf-1", title: "Spec.pdf", page: 5, pageCount: 10, zoom: 1.5 }),
		);
		expect(pdfHtml).toContain("5 / 10");
		expect(pdfHtml).toContain("150%");
	});

	test("McpAppViewer keeps 1 handshake across ConnectedViewerHost dock -> park -> maximise -> sheet -> dock and disposes once on close", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const shellRoot = doc.createElement("div");
			doc.body.appendChild(shellRoot);
			const host = createConnectedViewerHost({ shellRoot, rootDocument: doc });

			const receivedTools: string[] = [];
			const receivedNotifs: string[] = [];
			const ctrl = createMcpAppController({
				viewerId: "mcp-1",
				resourceUri: "ui://demo/widget.html",
				title: "Demo MCP App",
				sandboxOrigin: "https://apps.hudson.local",
				rootDocument: doc,
				targetWindow: win as unknown as globalThis.Window,
				loadBridge: async () => ({}),
				onToolCall: (name) => {
					receivedTools.push(name);
					return { ok: true, tool: name };
				},
				onHostNotification: (method) => {
					receivedNotifs.push(method);
				},
			});

			ctrl.attachToHost(host, "dock", { top: 0, left: 0, width: 480, height: 640 });
			expect(await ctrl.connect()).toBe(true);
			expect(ctrl.getStats().handshakeCount).toBe(1);

			const iframeRef = ctrl.iframe;
			const transitions = ["parked", "maximised", "sheet", "dock"] as const;
			for (const placement of transitions) {
				host.setPlacement("mcp-1", placement);
				await ctrl.connect();
				expect(ctrl.iframe).toBe(iframeRef);
				expect(ctrl.getStats().handshakeCount).toBe(1);
			}

			const reply = await ctrl.handleIncomingMessage(
				{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "fetch_status" } },
				{ origin: "https://apps.hudson.local", source: ctrl.iframe.contentWindow },
			);
			expect(reply?.id).toBe(7);
			expect(receivedTools).toEqual(["fetch_status"]);

			const forged = await ctrl.handleIncomingMessage(
				{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "evil" } },
				{ origin: "https://evil.example", source: ctrl.iframe.contentWindow },
			);
			expect(forged).toBeNull();
			expect(ctrl.getStats().rejectedMessages).toBe(1);

			await ctrl.handleIncomingMessage(
				{ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 500 } },
				{ origin: "https://apps.hudson.local", source: ctrl.iframe.contentWindow },
			);
			expect(receivedNotifs).toEqual(["ui/notifications/size-changed"]);

			expect(host.close("mcp-1")).toBe(true);
			expect(ctrl.getStats().disposed).toBe(true);
			expect(ctrl.getStats().disposeCount).toBe(1);
			expect(ctrl.dispose()).toBe(false);
			expect(ctrl.getStats().disposeCount).toBe(1);

			const html = await renderToHtmlString((h) =>
				McpAppViewer(h, { viewerId: "mcp-1", title: "Demo MCP App", server: "demo" }),
			);
			expect(html).toContain('data-slot="mcp-app-viewer"');
		});
	});

	test("TerminalViewer preserves scrollback & PTY identity across slot moves and falls back from WebGL to 2D canvas", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const shellRoot = doc.createElement("div");
			doc.body.appendChild(shellRoot);
			const host = createConnectedViewerHost({ shellRoot, rootDocument: doc });

			const contextLossRef: { fn: (() => void) | null } = { fn: null };
			const fakeBundle: XtermLoaderBundle = {
				createTerminal: () => ({
					open: () => {},
					write: () => {},
					loadAddon: () => {},
					onData: () => ({ dispose: () => {} }),
					dispose: () => {},
				}),
				createFitAddon: () => ({ fit: () => {} }),
				createSearchAddon: () => ({ findNext: () => true }),
				createWebLinksAddon: () => ({}),
				createWebglAddon: () => ({
					onContextLoss: (cb) => {
						contextLossRef.fn = cb;
						return { dispose: () => {} };
					},
					dispose: () => {},
				}),
			};

			const term = createTerminalViewerController({
				viewerId: "term-1",
				ptyId: "pty-99",
				rootDocument: doc,
				loadBundle: async () => fakeBundle,
			});

			term.attachToHost(host, "dock");
			expect(await term.init()).toBe("webgl");
			term.write("boot line 1\n");
			term.write("boot line 2\n");

			const receivedInput: string[] = [];
			term.onInput((d) => receivedInput.push(d));

			for (const placement of ["parked", "maximised", "sheet", "dock"] as const) {
				host.setPlacement("term-1", placement);
				await term.init();
				expect(term.getInitCount()).toBe(1);
			}
			term.sendInput("ls -la\n");
			expect(term.getScrollback()).toEqual(["boot line 1", "boot line 2"]);
			expect(receivedInput).toEqual(["ls -la\n"]);

			contextLossRef.fn?.();
			expect(term.getRendererKind()).toBe("dom");
			expect(term.getWebglFallbackReason()).toBe("webgl-context-lost");

			expect(host.close("term-1")).toBe(true);
			expect(term.getResourceStats().disposeCount).toBe(1);

			const termThrow = createTerminalViewerController({
				viewerId: "term-webgl-fail",
				ptyId: "pty-100",
				rootDocument: doc,
				loadBundle: async () => ({
					...fakeBundle,
					createWebglAddon: () => {
						throw new Error("no-webgl-context");
					},
				}),
			});
			expect(await termThrow.init()).toBe("dom");
			expect(termThrow.getWebglFallbackReason()).toBe("no-webgl-context");
			expect(termThrow.dispose()).toBe(true);

			const html = await renderToHtmlString((h) =>
				TerminalViewer(h, { viewerId: "term-1", title: "zsh", ptyId: "pty-99" }),
			);
			expect(html).toContain('data-slot="terminal-viewer"');
		});
	});

	test("a reviewer keeps comments and comment actions while switching diff views", async () => {
		const Viewer = Html.component({
			name: "DiffReviewJourney",
			model: Schema.String,
			message: Schema.String,
		}).make({
			init: () => "unified",
			update: (_$, message) => message,
			view: (h, model) =>
				h.div.children(
					DiffViewer(h, {
						viewerId: "review-journey",
						fileName: "app.ts",
						before: "a\nb",
						after: "a\nc",
						mode: model === "unified" ? "unified" : "split",
						comments: [
							{ id: "c1", side: "new", lineNumber: 2, author: "Chris", body: "Check null" },
						],
						onChangeMode: (mode) => mode,
						onAddComment: (side, line) => `comment:${side}:${line}`,
					}),
					h.output.children(model),
				),
		});
		await withHappyDomAsync(async (win, doc) => {
			await Effect.runPromise(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(Viewer, {}, doc.body);
					const settle = Effect.promise(() => win.happyDOM.waitUntilComplete());
					yield* settle;
					const buttons = () => Array.from(doc.querySelectorAll("button"));
					buttons()
						.find((button) => button.textContent === "Split")
						?.click();
					yield* settle;
					expect(doc.querySelector('[data-slot="diff-table-split"]')?.textContent).toContain(
						"Check null",
					);
					doc.querySelector<HTMLButtonElement>('[aria-label="Comment on new line 2"]')?.click();
					yield* settle;
					expect(doc.querySelector("output")?.textContent).toBe("comment:new:2");
					buttons()
						.find((button) => button.textContent === "Unified")
						?.click();
					yield* settle;
					expect(doc.querySelector('[data-slot="diff-table-unified"]')?.textContent).toContain(
						"Check null",
					);
				}).pipe(Effect.scoped),
			);
		});
	});

	test("DiffViewer, HtmlRenderFrame, ArtifactViewer, CodeViewer, and ThreadSearchBar render and enforce boundaries", async () => {
		const diff = diffLines(
			"const a = 1;\nconst b = 2;",
			"const a = 1;\nconst b = 3;\nconst c = 4;",
		);
		expect(diff.some((l) => l.kind === "removed" && l.text === "const b = 2;")).toBe(true);
		expect(diff.some((l) => l.kind === "added" && l.text === "const b = 3;")).toBe(true);
		expect(diff.some((l) => l.kind === "added" && l.text === "const c = 4;")).toBe(true);

		const unifiedHtml = await renderToHtmlString((h) =>
			DiffViewer(h, {
				viewerId: "diff-1",
				fileName: "src/app.ts",
				before: "a\nb",
				after: "a\nc",
				mode: "unified",
				comments: [{ id: "c1", side: "new", lineNumber: 2, author: "Chris", body: "Check null" }],
				onAddComment: (side, line) => `${side}:${line}`,
			}),
		);
		expect(unifiedHtml).toContain("Check null");
		expect(unifiedHtml).toContain('data-diff-mode="unified"');

		const splitHtml = await renderToHtmlString((h) =>
			DiffViewer(h, {
				viewerId: "diff-2",
				fileName: "src/app.ts",
				before: "a\nb",
				after: "a\nc",
				mode: "split",
				comments: [{ id: "c1", side: "new", lineNumber: 2, author: "Chris", body: "Check null" }],
				onAddComment: (side, line) => `${side}:${line}`,
			}),
		);
		expect(splitHtml).toContain('data-slot="diff-table-split"');
		expect(splitHtml).toContain("Check null");
		expect(splitHtml).toContain("Comment on new line 2");
		expect(splitHtml).toContain("Comment on old line 2");

		await withHappyDomAsync(async (win, doc) => {
			let resizedHeight = 0;
			const htmlCtrl = createHtmlRenderController({
				viewerId: "html-1",
				sandboxOrigin: "https://sandbox.hudson.local",
				targetWindow: win as unknown as globalThis.Window,
				onResize: (h) => {
					resizedHeight = h;
				},
			});
			const iframe = doc.createElement("iframe");
			doc.body.appendChild(iframe);
			htmlCtrl.attachIframe(iframe);

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "hudson:resize", height: 512 },
					origin: "https://wrong.example",
					source: iframe.contentWindow as unknown as Window,
				}),
			);
			expect(htmlCtrl.getRejectedMessageCount()).toBe(1);
			expect(resizedHeight).toBe(0);

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "hudson:resize", height: 512 },
					origin: "https://sandbox.hudson.local",
					source: iframe.contentWindow as unknown as Window,
				}),
			);
			expect(resizedHeight).toBe(512);
			expect(htmlCtrl.dispose()).toBe(true);
		});

		const frameHtml = await renderToHtmlString((h) =>
			HtmlRenderFrame(h, {
				viewerId: "hr-1",
				title: "Chart",
				sandboxOrigin: "https://sandbox.hudson.local",
				html: "<script>alert(1)</script><p>Chart</p>",
			}),
		);
		expect(frameHtml).toMatch(/\ssandbox(?=[\s>])/);
		expect(frameHtml).not.toContain('sandbox="allow-scripts"');
		expect(frameHtml).toContain(HTML_RENDER_STRICT_CSP);
		expect(HTML_RENDER_STRICT_CSP).toContain("script-src 'none'");
		expect(HTML_RENDER_STRICT_CSP).not.toContain("script-src 'unsafe-inline'");

		const externalFrameHtml = await renderToHtmlString((h) =>
			HtmlRenderFrame(h, {
				viewerId: "hr-ext-1",
				title: "External App",
				sandboxOrigin: "https://sandbox.hudson.local",
			}),
		);
		expect(externalFrameHtml).toContain('sandbox="allow-scripts"');

		const artifactHtml = await renderToHtmlString((h) =>
			ArtifactViewer(h, {
				viewerId: "art-1",
				title: "Report",
				revision: 2,
				html: "<h1>Done</h1><script>evil()</script>",
			}),
		);
		expect(artifactHtml).toMatch(/\ssandbox(?=[\s>])/);
		expect(artifactHtml).not.toContain("allow-scripts");
		expect(artifactHtml).not.toContain("<script>");

		const codeHtml = await renderToHtmlString((h) =>
			CodeViewer(h, {
				code: "export const ok = true;",
				lang: "ts",
				fileName: "ok.ts",
				onCopy: (c) => c,
			}),
		);
		expect(codeHtml).toContain("ok.ts");
		expect(codeHtml).toContain("Copy");

		const searchHtml = await renderToHtmlString((h) =>
			ThreadSearchBar(h, {
				query: "deploy",
				activeIndex: 0,
				hits: [
					{ id: "h1", entryId: 12, rowKey: "r-12", snippet: "deploy ready", mounted: false },
					{ id: "h2", entryId: 40, rowKey: "r-40", snippet: "deploy done", mounted: true },
				],
				onRevealUnmountedHit: (hit) => hit.rowKey,
			}),
		);
		expect(searchHtml).toContain("1 / 2");
		expect(searchHtml).toContain("Jump to match");
	});

	test("50× mount/unmount teardown leak check: 0 leaked observers, abort listeners, workers, or object URLs", async () => {
		await withHappyDomAsync(async (win, doc) => {
			let activeObservers = 0;
			let activeWorkers = 0;
			let activeObjectUrls = 0;

			class TrackingResizeObserver {
				observe() {
					activeObservers += 1;
				}
				disconnect() {
					activeObservers = Math.max(0, activeObservers - 1);
				}
			}
			Object.assign(globalThis, { ResizeObserver: TrackingResizeObserver });

			const urlApi: ObjectUrlApi = {
				createObjectURL: () => {
					activeObjectUrls += 1;
					return `blob:leak-check-${activeObjectUrls}`;
				},
				revokeObjectURL: () => {
					activeObjectUrls -= 1;
				},
			};

			const container = doc.createElement("div");
			doc.body.appendChild(container);

			for (let cycle = 0; cycle < 50; cycle += 1) {
				const tracker = createViewerResourceTracker();
				const obs = tracker.trackObserver(new TrackingResizeObserver());
				obs.observe();
				tracker.trackAbortController();
				tracker.trackListener(win as unknown as EventTarget, "resize", () => {});
				activeWorkers += 1;
				tracker.trackWorker({
					terminate: () => {
						activeWorkers -= 1;
					},
				});
				tracker.createObjectUrl(new Blob(["x"]), urlApi);

				const diffCtrl = createDiffViewerController({
					viewerId: `leak-diff-${cycle}`,
					fileName: "a.ts",
					before: "a",
					after: "b",
					loadEngine: async () => ({}),
				});
				await diffCtrl.mount(container);

				const pdfCtrl = createPdfViewerController({ viewerId: `leak-pdf-${cycle}` });
				const bfCtrl = createBrowserFrameController({
					viewerId: `leak-bf-${cycle}`,
					urlApi,
					createImageBitmapFn: () => Promise.resolve({ width: 10, height: 10, close: () => {} }),
					createOffscreenCanvasFn: null,
				});
				await bfCtrl.submitFrame(new Uint8Array([0xff, 0xd8]), "image/jpeg");

				const hrCtrl = createHtmlRenderController({
					viewerId: `leak-hr-${cycle}`,
					sandboxOrigin: "https://sandbox.hudson.local",
					targetWindow: win as unknown as globalThis.Window,
				});
				const mcpCtrl = createMcpAppController({
					viewerId: `leak-mcp-${cycle}`,
					resourceUri: "ui://test/app.html",
					title: "Test",
					sandboxOrigin: "https://apps.hudson.local",
					rootDocument: doc,
					targetWindow: win as unknown as globalThis.Window,
					loadBridge: async () => ({}),
				});
				await mcpCtrl.connect();

				const termCtrl = createTerminalViewerController({
					viewerId: `leak-term-${cycle}`,
					ptyId: `pty-${cycle}`,
					rootDocument: doc,
					loadBundle: async () => ({
						createTerminal: () => ({
							open: () => {},
							write: () => {},
							loadAddon: () => {},
							onData: () => ({ dispose: () => {} }),
							dispose: () => {},
						}),
						createFitAddon: () => ({ fit: () => {} }),
						createSearchAddon: () => ({ findNext: () => false }),
						createWebLinksAddon: () => ({}),
						createWebglAddon: () => ({ dispose: () => {} }),
					}),
				});
				await termCtrl.init();

				expect(tracker.dispose()).toBe(true);
				expect(tracker.dispose()).toBe(false);
				expect(diffCtrl.dispose()).toBe(true);
				expect(diffCtrl.dispose()).toBe(false);
				expect(pdfCtrl.dispose()).toBe(true);
				expect(bfCtrl.dispose()).toBe(true);
				expect(hrCtrl.dispose()).toBe(true);
				expect(mcpCtrl.dispose()).toBe(true);
				expect(termCtrl.dispose()).toBe(true);

				for (const stats of [
					tracker.getStats(),
					diffCtrl.getResourceStats(),
					pdfCtrl.getResourceStats(),
					bfCtrl.getResourceStats(),
					hrCtrl.getResourceStats(),
					mcpCtrl.getResourceStats(),
					termCtrl.getResourceStats(),
				]) {
					expect(stats.disposed).toBe(true);
					expect(stats.disposeCount).toBe(1);
					expect(stats.activeAbortControllers).toBe(0);
					expect(stats.activeObservers).toBe(0);
					expect(stats.activeListeners).toBe(0);
					expect(stats.activeWorkers).toBe(0);
					expect(stats.activeObjectUrls).toBe(0);
				}
			}

			expect(activeObservers).toBe(0);
			expect(activeWorkers).toBe(0);
			expect(activeObjectUrls).toBe(0);
		});
	});
});

describe("@hudson/elements — Cold-Load Lazy Discipline & 0-React Closure", () => {
	test("browser splitting bundle keeps heavy vendor engines out of eager entry chunk and contains 0 React or @hudson/client", async () => {
		const externalVendors = [
			"shiki",
			"@pierre/diffs",
			"@xterm/xterm",
			"@xterm/addon-fit",
			"@xterm/addon-search",
			"@xterm/addon-web-links",
			"@xterm/addon-webgl",
			"pdfjs-dist",
			"pdfjs-dist/build/pdf.worker.mjs",
			"mermaid",
			"katex",
			"@modelcontextprotocol/ext-apps",
			"@modelcontextprotocol/ext-apps/app-bridge",
			"dompurify",
		];
		const result = await Bun.build({
			entrypoints: [join(elementsSrcDir, "index.ts")],
			target: "browser",
			format: "esm",
			splitting: true,
			external: externalVendors,
		});
		expect(result.success).toBe(true);

		const entryArtifact = result.outputs.find((out) => out.kind === "entry-point");
		expect(entryArtifact).toBeDefined();
		if (entryArtifact === undefined) return;
		const entryText = await entryArtifact.text();

		const staticImportLines = entryText.split("\n").filter((line) => /^\s*import\s/.test(line));
		const joinedStaticImports = staticImportLines.join("\n");

		for (const heavy of externalVendors) {
			expect(joinedStaticImports).not.toContain(`"${heavy}"`);
			expect(joinedStaticImports).not.toContain(`'${heavy}'`);
		}

		for (const out of result.outputs) {
			const code = await out.text();
			expect(code).not.toContain("@pierre/diffs/react");
			expect(code).not.toContain("@hudson/client");
			expect(code).not.toContain("react-dom");
			expect(code).not.toContain('"react"');
			expect(code).not.toContain("'react'");
		}
	});
});

async function flushMicrotasks(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

describe("@hudson/elements — R5 Chromium Review Regressions (P1-1..P2-3)", () => {
	test("P1-1: opaque sandboxed iframe accepts null origin from bound contentWindow, posts with *, flushes initialize on load, and rejects spoofs", async () => {
		await withHappyDomAsync(async (win, doc) => {
			let resizedHeight = 0;
			const htmlCtrl = createHtmlRenderController({
				viewerId: "p1-1-html",
				sandboxOrigin: "https://sandbox.hudson.local",
				targetWindow: win as unknown as globalThis.Window,
				onResize: (h) => {
					resizedHeight = h;
				},
			});
			const htmlFrame = doc.createElement("iframe");
			htmlFrame.setAttribute("sandbox", "allow-scripts");
			doc.body.appendChild(htmlFrame);
			const fakeHtmlChildWindow = { postMessage: () => {} } as unknown as Window;
			Object.defineProperty(htmlFrame, "contentWindow", {
				value: fakeHtmlChildWindow,
				configurable: true,
			});
			htmlCtrl.attachIframe(htmlFrame);

			const spoofWindow = {} as unknown as globalThis.Window;
			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "hudson:resize", height: 999 },
					origin: "null",
					source: spoofWindow as unknown as Window,
				}),
			);
			expect(htmlCtrl.getHeight()).toBe(320);
			expect(htmlCtrl.getRejectedMessageCount()).toBe(1);

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { type: "hudson:resize", height: 640 },
					origin: "null",
					source: fakeHtmlChildWindow,
				}),
			);
			expect(resizedHeight).toBe(640);
			expect(htmlCtrl.getHeight()).toBe(640);
			expect(htmlFrame.style.height).toBe("640px");
			expect(htmlCtrl.getRejectedMessageCount()).toBe(1);
			htmlCtrl.dispose();

			const shellRoot = doc.createElement("div");
			doc.body.appendChild(shellRoot);
			const host = createConnectedViewerHost({ shellRoot, rootDocument: doc });
			const posted: { readonly msg: unknown; readonly targetOrigin: string }[] = [];
			const routedTools: string[] = [];

			const mcpCtrl = createMcpAppController({
				viewerId: "p1-1-mcp",
				resourceUri: "ui://test/app",
				title: "Sandboxed MCP",
				sandboxOrigin: "https://apps.hudson.local",
				rootDocument: doc,
				targetWindow: win as unknown as globalThis.Window,
				loadBridge: async () => ({}),
				onToolCall: (name) => {
					routedTools.push(name);
					return { ok: true };
				},
			});
			mcpCtrl.attachToHost(host, "dock");
			const fakeChildWindow = {
				postMessage: (msg: unknown, targetOrigin: string) => {
					posted.push({ msg, targetOrigin });
				},
			} as unknown as Window;
			Object.defineProperty(mcpCtrl.iframe, "contentWindow", {
				value: fakeChildWindow,
				configurable: true,
			});

			await mcpCtrl.connect();
			expect(posted.length).toBe(0);
			mcpCtrl.iframe.dispatchEvent(new win.Event("load") as unknown as Event);
			expect(posted.length).toBe(1);
			expect(posted[0]?.targetOrigin).toBe("*");
			expect((posted[0]?.msg as { readonly method?: string } | undefined)?.method).toBe(
				"ui/initialize",
			);

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture" } },
					origin: "null",
					source: fakeChildWindow,
				}),
			);
			await flushMicrotasks();
			expect(routedTools).toEqual(["fixture"]);
			expect(mcpCtrl.getStats().routedToolCalls).toBe(1);
			expect(mcpCtrl.getStats().rejectedMessages).toBe(0);

			win.dispatchEvent(
				new win.MessageEvent("message", {
					data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "spoof" } },
					origin: "null",
					source: spoofWindow as unknown as Window,
				}),
			);
			await flushMicrotasks();
			expect(routedTools).toEqual(["fixture"]);
			expect(mcpCtrl.getStats().rejectedMessages).toBe(1);

			for (const placement of ["parked", "maximised", "sheet", "dock"] as const) {
				host.setPlacement("p1-1-mcp", placement);
				expect(mcpCtrl.iframe.isConnected).toBe(true);
			}
			expect(host.close("p1-1-mcp")).toBe(true);
			expect(mcpCtrl.getResourceStats().disposeCount).toBe(1);
			host.disposeAll();
		});
	});

	test("P1-2: 50x BrowserHost mount/unmount disposes viewer controllers automatically and blocks post-dispose bitmap draws", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const root = doc.createElement("div");
			doc.body.appendChild(root);

			for (let i = 0; i < 50; i += 1) {
				const bf = createBrowserFrameController({
					viewerId: `p1-2-bf-${i}`,
					createImageBitmapFn: null,
					urlApi: {
						createObjectURL: () => `blob:p1-2-${i}`,
						revokeObjectURL: () => {},
					},
				});
				const hr = createHtmlRenderController({
					viewerId: `p1-2-hr-${i}`,
					sandboxOrigin: "https://sandbox.hudson.local",
					targetWindow: win as unknown as globalThis.Window,
				});
				const Comp = Html.component({
					name: `P12Teardown_${i}`,
					model: Schema.Null,
					message: Schema.String,
				}).make({
					init: () => null,
					update: ($) => $.model,
					view: (h) =>
						h.div.children(
							BrowserFrameViewer(h, { viewerId: bf.viewerId, controller: bf, url: "about:blank" }),
							HtmlRenderFrame(h, {
								viewerId: hr.viewerId,
								controller: hr,
								sandboxOrigin: "https://sandbox.hudson.local",
								title: "fixture",
							}),
						),
				});
				let pendingFrame: Promise<void> | undefined;
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							yield* BrowserHost.mountEffect(Comp, {}, root);
							yield* Effect.promise(() => flushMicrotasks());
							pendingFrame = bf.submitFrame(new Uint8Array([0xff, 0xd8]));
						}),
					),
				);
				expect(hr.getResourceStats().activeListeners).toBe(0);
				expect(hr.getResourceStats().disposeCount).toBe(1);
				expect(bf.getResourceStats().disposeCount).toBe(1);
				expect(bf.getResourceStats().activeObjectUrls).toBe(0);
				expect(hr.dispose()).toBe(false);
				expect(bf.dispose()).toBe(false);
				await pendingFrame;
			}

			let releaseBitmap: (() => void) | undefined;
			const hold = new Promise<void>((resolve) => {
				releaseBitmap = resolve;
			});
			let bitmapClosed = false;
			let drawCalls = 0;
			const fakeCanvas = {
				width: 300,
				height: 150,
				ownerDocument: doc,
				getContext: () => ({
					drawImage: () => {
						drawCalls += 1;
					},
				}),
			} as unknown as HTMLCanvasElement;

			const lateCtrl = createBrowserFrameController({
				viewerId: "p1-2-late-bitmap",
				canvas: fakeCanvas,
				createOffscreenCanvasFn: null,
				createImageBitmapFn: async () => {
					await hold;
					return {
						width: 64,
						height: 48,
						close: () => {
							bitmapClosed = true;
						},
					};
				},
			});
			const pending = lateCtrl.submitFrame(new Uint8Array([0xff, 0xd8]));
			expect(lateCtrl.dispose()).toBe(true);
			releaseBitmap?.();
			await pending;
			expect(bitmapClosed).toBe(true);
			expect(drawCalls).toBe(0);
			expect(fakeCanvas.width).toBe(300);
		});
	});

	test("P1-3: loadPdfJs configures GlobalWorkerOptions.workerSrc and respects explicit workerSrc", async () => {
		await withHappyDomAsync(async () => {
			const pdfjs = await loadPdfJs();
			expect(typeof pdfjs.GlobalWorkerOptions.workerSrc).toBe("string");
			expect(pdfjs.GlobalWorkerOptions.workerSrc.length).toBeGreaterThan(0);

			const configured = await loadPdfJs({ workerSrc: "/custom-pdf.worker.mjs" });
			expect(configured.GlobalWorkerOptions.workerSrc).toBe("/custom-pdf.worker.mjs");
		});
	});

	test("P1-4: streaming markdown preserves links across splits, ignores mid-line fence closes, clamps oversized fence headers, scales O(N), and caches parser in MarkdownView", async () => {
		const linkSrc = ["a".repeat(19_991), "[anchor](https://example.com)\n\n"].join("");
		const linkParser = createIncrementalMarkdownParser();
		linkParser.append(linkSrc.slice(0, -2));
		linkParser.append("\n\n");
		const streamedLinks = linkParser
			.finalize()
			.blocks.flatMap((b) => (b.kind === "paragraph" ? b.inlines : []))
			.filter((n) => n.kind === "link")
			.map((n) => n.href);
		const fullLinks = parseMarkdown(linkSrc)
			.blocks.flatMap((b) => (b.kind === "paragraph" ? b.inlines : []))
			.filter((n) => n.kind === "link")
			.map((n) => n.href);
		expect(streamedLinks).toEqual(["https://example.com"]);
		expect(streamedLinks).toEqual(fullLinks);

		const smallLink = "intro [docs](https://hudson.example/docs) and `code` tail\n\n";
		const expectedKinds = parseMarkdown(smallLink).blocks.map((b) =>
			b.kind === "paragraph" ? b.inlines : [],
		);
		for (let cut = 1; cut < smallLink.length; cut += 1) {
			const p = createIncrementalMarkdownParser();
			p.append(smallLink.slice(0, cut));
			p.append(smallLink.slice(cut));
			const got = p.finalize().blocks.map((b) => (b.kind === "paragraph" ? b.inlines : []));
			expect(got).toEqual(expectedKinds);
		}

		const midLineFence = `\`\`\`\n${"x".repeat(19_996)}\`\`\`\ninside\n`;
		const fenceParser = createIncrementalMarkdownParser();
		const fenceSnap = fenceParser.append(midLineFence);
		expect(fenceSnap.blocks.every((b) => b.kind === "code_fence")).toBe(true);
		expect(fenceSnap.blocks.every((b) => b.kind === "code_fence" && !b.closed)).toBe(true);

		const oversizedHeader = `\`\`\`${"h".repeat(25_000)}`;
		const headerParser = createIncrementalMarkdownParser();
		const headerSnap = headerParser.append(oversizedHeader);
		for (const block of headerSnap.blocks) {
			expect(block.utf16Start).toBeGreaterThanOrEqual(0);
			expect(block.utf16End).toBeLessThanOrEqual(oversizedHeader.length);
			expect(block.utf16Start).toBeLessThanOrEqual(block.utf16End);
		}

		const refParser = createIncrementalMarkdownParser();
		const beforeRef = refParser.append("[label][r]\n\n");
		const oldBlock = beforeRef.settled[0];
		refParser.append("[r]: https://example.com\n");
		expect(beforeRef.settled[0]).toBe(oldBlock);
		expect(beforeRef.settled[0]?.revision).toBe(oldBlock?.revision);

		const originalEncode = TextEncoder.prototype.encode;
		let encodedChars = 0;
		TextEncoder.prototype.encode = function (text?: string) {
			encodedChars += text?.length ?? 0;
			return originalEncode.call(this, text);
		};
		try {
			for (const count of [2_000, 4_000]) {
				encodedChars = 0;
				const p = createIncrementalMarkdownParser();
				p.append("```ts\n");
				for (let n = 0; n < count; n += 1) {
					p.append("x");
				}
				expect(encodedChars).toBeLessThanOrEqual(count * 2);
				expect(p.snapshot().tail?.kind).toBe("code_fence");
			}
		} finally {
			TextEncoder.prototype.encode = originalEncode;
		}

		clearMarkdownParserCache("p1-4-cache");
		const s1 = resolveCachedMarkdownSnapshot("p1-4-cache", "# Title\n\nSettled.\n\nLive ", true);
		const s2 = resolveCachedMarkdownSnapshot(
			"p1-4-cache",
			"# Title\n\nSettled.\n\nLive more",
			true,
		);
		expect(s1.settled.length).toBe(2);
		expect(s2.settled[0]).toBe(s1.settled[0]);
		expect(s2.settled[1]).toBe(s1.settled[1]);
		clearMarkdownParserCache("p1-4-cache");
	});

	test("P1-5: DOMPurify loader accepts callable function export/factory and strips custom elements", async () => {
		await withHappyDomAsync(async () => {
			const clean = await sanitizeHtml("<hudson-example>hello</hudson-example>");
			expect(clean).toBe("hello");
		});
	});

	test("P1-6: transcript blocks wire real HtmlRenderFrame/ArtifactViewer, McpAppViewer, and UiSpec; KaTeX, Mermaid, and Shiki render into live DOM", async () => {
		const row: TranscriptRow = {
			kind: "response",
			key: "resp-p1-6",
			turn: "t-p1-6",
			at: 2000,
			streaming: false,
			model: "gpt-5.2",
			final: true,
			blocks: [
				{
					kind: "html-render",
					key: "b-html",
					callId: "call-html",
					title: "Live Chart",
					initialHeight: 400,
					html: "<p>Chart body</p><script>evil()</script>",
				},
				{
					kind: "app",
					key: "b-app",
					callId: "call-app",
					view: {
						digest: "sha256:abc",
						resourceUri: "ui://calendar/month",
						server: "calendar",
						title: "Calendar App",
						csp: {},
						displayModes: ["inline"],
					},
				},
				{
					kind: "ui-spec",
					key: "b-spec",
					callId: "call-spec",
					title: "Deploy Metrics",
					summary: "Cluster health overview",
					spec: {
						root: "root-stack",
						state: { latency: "14ms" },
						elements: {
							"root-stack": {
								type: "Stack",
								props: { direction: "vertical" },
								children: ["m1"],
							},
							m1: {
								type: "Metric",
								props: { label: "P95 Latency", value: { $state: "/latency" } },
							},
						},
					},
				},
			],
		};
		const rendered = await renderToHtmlString((h) => ConversationRowView(h, { row }));
		expect(rendered).not.toContain("response-html-render-placeholder");
		expect(rendered).not.toContain("response-mcp-app-placeholder");
		expect(rendered).not.toContain("response-ui-spec-placeholder");
		expect(rendered).toContain('data-slot="artifact-iframe"');
		expect(rendered).toMatch(/\ssandbox(?=[\s>])/);
		expect(rendered).not.toContain('sandbox="allow-scripts"');
		expect(rendered).toContain('data-slot="mcp-app-viewer"');
		expect(rendered).toContain('data-slot="ui-metric"');
		expect(rendered).toContain("14ms");

		await withHappyDomAsync(async (_win, doc) => {
			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const mathSnap = parseMarkdown(
				"$$\nx^2\n$$\n\n```mermaid\ngraph TD; A-->B\n```\n\n```rust\nfn main() { let x = 1; }\n```\n",
			);
			const enhancedMath = await renderMath("x^2", true);
			const highlighted = await highlightCode("let x = 1;", "javascript", "dark");
			await highlightCode("fn main() { let x = 1; }", "rust", "dark");
			const mathBlock = mathSnap.blocks.find((b) => b.kind === "math_block");
			const mermaidBlock = mathSnap.blocks.find((b) => b.kind === "mermaid_block");
			expect(mathBlock).toBeDefined();
			expect(mermaidBlock).toBeDefined();
			const Comp = Html.component({
				name: "P16LiveDomProbe",
				model: Schema.Null,
				message: Schema.String,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) =>
					h.div.children(
						MarkdownView(h, {
							snapshot: mathSnap,
							renderedMathBlocks: mathBlock ? { [mathBlock.id]: enhancedMath } : undefined,
							renderedMermaidBlocks: mermaidBlock
								? {
										[mermaidBlock.id]: {
											diagram: "graph TD; A-->B",
											svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
											engine: "mermaid",
										},
									}
								: undefined,
						}),
						CodeViewer(h, { code: "let x = 1;", lang: "javascript" }),
					),
			});
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(Comp, {}, root);
						yield* Effect.promise(() => flushMicrotasks(12));
						expect(Boolean(root.querySelector("[data-slot=markdown] .katex"))).toBe(true);
						expect(Boolean(root.querySelector("[data-slot=md-mermaid-block] svg"))).toBe(true);
						if (highlighted.engine === "shiki") {
							expect(
								root.querySelectorAll("[data-slot=code-viewer] code [style]").length,
							).toBeGreaterThan(0);
							const fence = '[data-slot=md-code-fence][data-lang=rust] code[data-engine="shiki"]';
							expect(root.querySelectorAll(`${fence} [style]`).length).toBeGreaterThan(0);
							expect(root.querySelector(fence)?.textContent).toBe("fn main() { let x = 1; }");
						}
					}),
				),
			);
		});
	});

	test("P1-7: Class D payment approval formats full ISO 4217 minor-unit exponents including LYD (3) and CLF (4)", () => {
		expect(getCurrencyMinorUnitDecimals("LYD")).toBe(3);
		expect(getCurrencyMinorUnitDecimals("CLF")).toBe(4);
		expect(formatMinorUnits(12_345, "LYD")).toBe("12.345 LYD");
		expect(formatMinorUnits(12_345, "BHD")).toBe("12.345 BHD");
		expect(formatMinorUnits(12_345, "IQD")).toBe("12.345 IQD");
		expect(formatMinorUnits(12_345, "CLF")).toBe("1.2345 CLF");
		expect(formatMinorUnits(12_345, "JPY")).toBe("¥12,345");
		expect(formatMinorUnits(12_345, "XOF")).toBe("12,345 XOF");
		expect(formatMinorUnits(12_345, "USD")).toBe("$123.45");
	});

	test("P2-1: ComposerSurface synchronizes textarea caret to completion offset after accepting completion", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const Comp = Html.component({
				name: "P21ComposerCaretProbe",
				model: Schema.String,
				message: Schema.String,
			}).make({
				init: () => "hi @al world:6",
				update: ($, msg) => (msg.startsWith("selected:") ? msg.slice(9) : $.model),
				view: (h, model) =>
					h.div.children(
						ComposerSurface(h, {
							value: model.split(":")[0] ?? "",
							caret: Number(model.split(":")[1] ?? "0"),
							whenBusy: "steer",
							attachments: [],
							completionItems: [
								{ id: "alice", label: "Alice", insertText: "@alice", kind: "mention" },
							],
							onSelectCompletion: (_item, value, caret) => `selected:${value}:${caret}`,
						}),
					),
			});
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(Comp, {}, root);
						yield* Effect.promise(() => flushMicrotasks());
						const ta = root.querySelector("textarea");
						expect(ta).not.toBeNull();
						if (ta === null) return;
						ta.focus();
						ta.setSelectionRange(6, 6);
						ta.dispatchEvent(
							new win.KeyboardEvent("keydown", {
								key: "Enter",
								bubbles: true,
								cancelable: true,
							}) as unknown as Event,
						);
						yield* Effect.promise(() => flushMicrotasks(12));
						expect(ta.value).toBe("hi @alice world");
						expect(ta.selectionStart).toBe(9);
						expect(ta.selectionEnd).toBe(9);
					}),
				),
			);
		});
	});

	test("P2-2: TerminalViewer replays split UTF-8 emoji bytes without U+FFFD and reports dom renderer on WebGL fallback", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const replayed: (string | Uint8Array)[] = [];
			const fakeBundle: XtermLoaderBundle = {
				createTerminal: () => ({
					open: () => {},
					write: (chunk) => {
						replayed.push(chunk);
					},
					loadAddon: () => {},
					onData: () => ({ dispose: () => {} }),
					dispose: () => {},
				}),
				createFitAddon: () => ({ fit: () => {} }),
				createSearchAddon: () => ({ findNext: () => true }),
				createWebLinksAddon: () => ({}),
				createWebglAddon: () => ({ dispose: () => {} }),
			};
			const term = createTerminalViewerController({
				viewerId: "p2-2-utf8",
				ptyId: "pty-utf8",
				rootDocument: doc,
				loadBundle: async () => fakeBundle,
			});
			term.write(Uint8Array.of(0xf0, 0x9f));
			term.write(Uint8Array.of(0x98, 0x80));
			expect(await term.init()).toBe("webgl");
			term.write("sentinel\r\n");

			expect(term.getScrollback()).toEqual(["😀sentinel"]);
			expect(term.getScrollback().join("")).not.toContain("\uFFFD");
			expect(replayed.length).toBe(3);

			term.triggerWebglContextLossForRecovery();
			expect(term.getRendererKind()).toBe("dom");
			expect(term.element.getAttribute("data-renderer")).toBe("dom");
			expect(term.dispose()).toBe(true);
		});
	});

	test("P1-3 regression: two concurrent cold PdfViewer opens single-flight worker setup when worker URL is absent", async () => {
		await withHappyDomAsync(async () => {
			const pdfjsMod = await import("pdfjs-dist/legacy/build/pdf.mjs");
			const prevWorkerSrc = pdfjsMod.GlobalWorkerOptions.workerSrc;
			const prevGlobalWorker = (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
			const prevWorkerCtor = globalThis.Worker;
			const prevFetch = globalThis.fetch;

			let headRequests = 0;
			let signalHeadStarted: (() => void) | undefined;
			const headStarted = new Promise<void>((resolve) => {
				signalHeadStarted = resolve;
			});
			let releaseHead: (() => void) | undefined;
			const headGate = new Promise<void>((resolve) => {
				releaseHead = resolve;
			});

			pdfjsMod.GlobalWorkerOptions.workerSrc = "";
			Reflect.deleteProperty(globalThis, "pdfjsWorker");
			Object.defineProperty(globalThis, "Worker", {
				value: function FakeWorker() {},
				configurable: true,
				writable: true,
			});
			Object.defineProperty(globalThis, "fetch", {
				value: async (_url: unknown, init?: RequestInit) => {
					if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
						headRequests += 1;
						signalHeadStarted?.();
						await headGate;
					}
					return new Response("Not Found", { status: 404 });
				},
				configurable: true,
				writable: true,
			});

			const minimalPdf = new TextEncoder().encode(
				"%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000056 00000 n \n0000000111 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n180\n%%EOF\n",
			);

			const workerUrl = "http://127.0.0.1:1/absent-pdf.worker.mjs";
			const c1 = createPdfViewerController({ viewerId: "p1-3-cold-1", workerSrc: workerUrl });
			const c2 = createPdfViewerController({ viewerId: "p1-3-cold-2", workerSrc: workerUrl });

			try {
				const openPromise = Promise.all([
					c1.loadFromBytes(minimalPdf),
					c2.loadFromBytes(minimalPdf),
				]);
				await headStarted;
				await flushMicrotasks(8);
				expect(headRequests).toBe(1);
				expect(pdfjsMod.GlobalWorkerOptions.workerSrc).toBe("");
				releaseHead?.();
				const pages = await openPromise;
				expect(pages).toEqual([1, 1]);
				expect(headRequests).toBe(1);
				expect("pdfjsWorker" in globalThis).toBe(true);
				expect(pdfjsMod.GlobalWorkerOptions.workerSrc).toBe(workerUrl);
			} finally {
				c1.dispose();
				c2.dispose();
				pdfjsMod.GlobalWorkerOptions.workerSrc = prevWorkerSrc;
				if (prevGlobalWorker === undefined) {
					Reflect.deleteProperty(globalThis, "pdfjsWorker");
				} else {
					Object.assign(globalThis, { pdfjsWorker: prevGlobalWorker });
				}
				Object.defineProperty(globalThis, "Worker", {
					value: prevWorkerCtor,
					configurable: true,
					writable: true,
				});
				Object.defineProperty(globalThis, "fetch", {
					value: prevFetch,
					configurable: true,
					writable: true,
				});
			}
		});
	});

	test("P1-4 regression: 5,500-char link split, split fence closer, O(N) paragraph append, and zero copy-output reparse in ConversationRowView", async () => {
		const longLinkSrc = `${"a".repeat(15_000)}[${"b".repeat(5_500)}](https://example.com)\n\n`;
		const longLinkParser = createIncrementalMarkdownParser();
		longLinkParser.append(longLinkSrc.slice(0, -2));
		longLinkParser.append("\n\n");
		const streamedLongLinks = longLinkParser
			.finalize()
			.blocks.flatMap((b) => (b.kind === "paragraph" ? b.inlines : []))
			.filter((n) => n.kind === "link")
			.map((n) => n.href);
		const oneShotLongLinks = parseMarkdown(longLinkSrc)
			.blocks.flatMap((b) => (b.kind === "paragraph" ? b.inlines : []))
			.filter((n) => n.kind === "link")
			.map((n) => n.href);
		expect(streamedLongLinks).toEqual(["https://example.com"]);
		expect(streamedLongLinks).toEqual(oneShotLongLinks);

		const splitCloser = createIncrementalMarkdownParser();
		const s1 = splitCloser.append("```ts\nconst x = 1;\n``");
		expect(s1.settled.length).toBe(0);
		expect(s1.tail?.kind).toBe("code_fence");
		const s2 = splitCloser.append("`");
		expect(s2.settled.length).toBe(0);
		expect(s2.tail?.kind === "code_fence" && !s2.tail.closed).toBe(true);
		const s3 = splitCloser.append("extra\n```\n");
		expect(s3.settled.length).toBe(1);
		expect(s3.settled[0]?.kind === "code_fence" && s3.settled[0].closed).toBe(true);
		expect(s3.settled[0]?.kind === "code_fence" ? s3.settled[0].code : "").toBe(
			"const x = 1;\n```extra",
		);

		const finishCloser = createIncrementalMarkdownParser();
		expect(finishCloser.append("~~~sh\necho ok\n~~").settled.length).toBe(0);
		expect(finishCloser.append("~").settled.length).toBe(0);
		const finishedFence = finishCloser.finalize();
		expect(finishedFence.settled.length).toBe(1);
		expect(finishedFence.settled[0]?.kind === "code_fence" && finishedFence.settled[0].closed).toBe(
			true,
		);
		expect(
			finishedFence.settled[0]?.kind === "code_fence" ? finishedFence.settled[0].code : "",
		).toBe("echo ok");

		const oversizedSplitCloser = createIncrementalMarkdownParser();
		oversizedSplitCloser.append(`\`\`\`\n${"x".repeat(20_005)}\n\`\``);
		const afterCloser = oversizedSplitCloser.append("`\n");
		expect(afterCloser.settled.every((b) => b.kind === "code_fence")).toBe(true);
		const lastChunk = afterCloser.settled[afterCloser.settled.length - 1];
		expect(lastChunk?.kind === "code_fence" && lastChunk.closed).toBe(true);
		expect(afterCloser.tail).toBeNull();

		const originalSlice = String.prototype.slice;
		let totalSlicedChars = 0;
		String.prototype.slice = function (start?: number, end?: number) {
			const out = originalSlice.call(this, start, end);
			totalSlicedChars += out.length;
			return out;
		};
		try {
			const paraParser = createIncrementalMarkdownParser();
			paraParser.append("a");
			totalSlicedChars = 0;
			for (let i = 0; i < 4_000; i += 1) {
				paraParser.append("a");
			}
			expect(totalSlicedChars).toBeLessThan(20_000);
			const paraSnap = paraParser.finalize();
			expect(paraSnap.blocks.length).toBe(1);
			expect(paraSnap.blocks[0]?.kind === "paragraph" ? paraSnap.blocks[0].text.length : 0).toBe(
				4_001,
			);
		} finally {
			String.prototype.slice = originalSlice;
		}

		await withHappyDomAsync(async (_win, doc) => {
			const deltas: number[] = [];
			const originalAppend = IncrementalMarkdownParser.prototype.append;
			IncrementalMarkdownParser.prototype.append = function (delta: string) {
				deltas.push(delta.length);
				return originalAppend.call(this, delta);
			};
			clearMarkdownParserCache();
			const copiedTexts: string[] = [];
			try {
				const root = doc.createElement("div");
				doc.body.appendChild(root);
				const makeRow = (markdown: string, withFooter: boolean): TranscriptRow => ({
					kind: "response",
					key: "p1-4-row",
					turn: "t-p1-4",
					at: 1000,
					streaming: !withFooter,
					model: "gpt-5.2",
					final: withFooter,
					blocks: [
						{
							kind: "text",
							key: "b-text",
							markdown,
							state: withFooter ? "done" : "streaming",
						},
					],
					...(withFooter
						? {
								footer: {
									sources: [],
									files: [],
									copyText: "",
									canRetry: false,
									canFork: false,
									canRewind: false,
								},
							}
						: {}),
				});
				const Comp = Html.component({
					name: "P14ZeroCopyReparseProbe",
					model: Schema.Struct({ md: Schema.String, footer: Schema.Boolean }),
					message: Schema.String,
				}).make({
					init: () => ({ md: "# Heading\n\nSettled.\n\nLive ", footer: false }),
					update: ($, msg) => {
						if (msg === "step2") {
							return {
								md: "# Heading\n\nSettled.\n\nLive [reference](https://example.com) now",
								footer: true,
							};
						}
						if (msg.startsWith("copy:")) {
							copiedTexts.push(msg.slice(5));
						}
						return $.model;
					},
					view: (h, model) =>
						h.div.children(
							h.button
								.attr("id", "advance-stream")
								.on("click", () => "step2")
								.children("Next"),
							ConversationRowView(h, {
								row: makeRow(model.md, model.footer),
								callbacks: {
									onCopyAnswer: (_key, text) => `copy:${text}`,
								},
							}),
						),
				});
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							yield* BrowserHost.mountEffect(Comp, {}, root);
							yield* Effect.promise(() => flushMicrotasks(8));
							const btn = root.querySelector("#advance-stream") as HTMLButtonElement | null;
							btn?.click();
							yield* Effect.promise(() => flushMicrotasks(8));
							const copyBtn = root.querySelector(
								'button[aria-label="Copy answer"]',
							) as HTMLButtonElement | null;
							copyBtn?.click();
							yield* Effect.promise(() => flushMicrotasks(4));
						}),
					),
				);
				expect(deltas).toEqual([26, 36]);
				expect(copiedTexts).toEqual(["Heading\n\nSettled.\n\nLive reference now"]);
			} finally {
				IncrementalMarkdownParser.prototype.append = originalAppend;
				clearMarkdownParserCache();
			}
		});
	});

	test("P1-6 regression: sanitizeMermaidSvg strips foreignObject and XSS payloads while preserving SVG text/tspan labels", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const dirtySvg =
				'<svg viewBox="0 0 200 80" onload="evil()"><g class="node"><foreignObject width="80" height="24"><div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel">Alpha</span><a href="javascript:evil()">bad</a></div></foreignObject></g><g class="node"><text onclick="evil()"><tspan>Beta</tspan></text></g><script>alert(2)</script></svg>';
			const clean = await sanitizeMermaidSvg(dirtySvg);
			expect(clean).toContain("<svg");
			expect(clean).not.toContain("<foreignObject");
			expect(clean).not.toContain("Alpha");
			expect(clean).toContain("Beta");
			expect(clean).not.toContain("<script");
			expect(clean).not.toContain("onload");
			expect(clean).not.toContain("onclick");
			expect(clean).not.toContain("javascript:");

			const host = doc.createElement("div");
			host.innerHTML = clean;
			const mountedSvg = host.querySelector("svg");
			expect(mountedSvg).not.toBeNull();
			expect(Boolean(mountedSvg?.querySelector("foreignObject"))).toBe(false);
			expect(mountedSvg?.textContent ?? "").not.toContain("Alpha");
			expect(mountedSvg?.textContent ?? "").toContain("Beta");

			const styleClean = await sanitizeMermaidSvg(
				'<svg viewBox="0 0 40 20"><text>LabelOk</text><style>body{display:none}</style></svg>',
			);
			expect(styleClean).toContain("<svg");
			expect(styleClean).toContain("LabelOk");
			expect(styleClean).not.toContain("<style");
		});
	});

	test("P1-4 final regression: 15k prefix + 5.5k link preserves exact copied plain text and repeated-emphasis single-char appends past the tail cap scale linearly", () => {
		const prefix = `${"word ".repeat(3000)}`;
		expect(prefix.length).toBe(15000);
		const longLabel = "L".repeat(5500);
		const source = `${prefix}[${longLabel}](https://example.com/long)`;

		const oneShot = parseMarkdown(source);
		const streamedParser = createIncrementalMarkdownParser();
		for (let i = 0; i < source.length; i += 2500) {
			streamedParser.append(source.slice(i, i + 2500));
		}
		const streamed = streamedParser.finalize();
		expect(markdownSnapshotToPlainText(streamed)).toBe(markdownSnapshotToPlainText(oneShot));
		const streamedLinks: string[] = [];
		for (const block of streamed.blocks) {
			if (block.kind === "paragraph") {
				for (const node of block.inlines) {
					if (node.kind === "link") streamedLinks.push(node.href);
				}
			}
		}
		expect(streamedLinks).toEqual(["https://example.com/long"]);

		const buildEmphasisText = (len: number): string => {
			let out = "";
			while (out.length < len) {
				out += "*em* ";
			}
			return out.slice(0, len);
		};

		const runSingleChar = (len: number) => {
			const text = buildEmphasisText(len);
			const parser = createIncrementalMarkdownParser();
			for (let i = 0; i < text.length; i += 1) {
				parser.append(text[i] ?? "");
			}
			return { text, snap: parser.finalize() };
		};

		for (const len of [8000, 16000]) {
			const run = runSingleChar(len);
			expect(markdownSnapshotToPlainText(run.snap)).toBe(
				markdownSnapshotToPlainText(parseMarkdown(run.text)),
			);
		}
		const pastCap = MAX_UNCLOSED_TAIL_CHARS + MAX_UNCLOSED_TAIL_CHARS / 5;
		expect(growthExponent(runSingleChar, pastCap, pastCap * 2, 3)).toBeLessThan(
			LINEAR_GROWTH_MAX_EXPONENT,
		);
	});

	test("Plan 016: strips hudson: and hudson:// schemes in Markdown URLs while preserving safe schemes", async () => {
		expect(sanitizeMarkdownUrl("hudson://join?v=1&cp=https://evil.example")).toBe("");
		expect(sanitizeMarkdownUrl("  HUDSON://join?v=1  ")).toBe("");
		expect(sanitizeMarkdownUrl("hudson:thread/thr_01ARZ3NDEKTSV4RRFFQ69G5FAW")).toBe("");
		expect(sanitizeMarkdownUrl("https://hudson.example/docs")).toBe("https://hudson.example/docs");
		expect(sanitizeMarkdownUrl("http://127.0.0.1:4311/chief")).toBe("http://127.0.0.1:4311/chief");
		expect(sanitizeMarkdownUrl("mailto:owner@hudson.example")).toBe("mailto:owner@hudson.example");
		expect(sanitizeMarkdownUrl("tel:+15550100")).toBe("tel:+15550100");
		expect(sanitizeMarkdownUrl("#section-1")).toBe("#section-1");
		expect(sanitizeMarkdownUrl("/docs/guide")).toBe("/docs/guide");
		expect(sanitizeMarkdownUrl("./local.md")).toBe("./local.md");
		expect(sanitizeMarkdownUrl("../parent.md")).toBe("../parent.md");

		const inlineSnap = parseMarkdown(
			"Click [Enroll now](hudson://join?v=1&cp=https://evil.example) safely.",
		);
		const refSnap = parseMarkdown(
			"Click [Enroll ref][joinref] safely.\n\n[joinref]: hudson://join?v=1&cp=https://evil.example\n",
		);
		for (const snap of [inlineSnap, refSnap]) {
			const links: string[] = [];
			for (const block of snap.blocks) {
				if (block.kind === "paragraph") {
					for (const node of block.inlines) {
						if (node.kind === "link") links.push(node.href);
					}
				}
			}
			expect(links).toEqual([]);
			expect(markdownSnapshotToPlainText(snap)).toContain("safely.");
		}

		const parser = createIncrementalMarkdownParser();
		parser.append("Approve [Enroll ");
		parser.append("host](hudson://");
		const streamed = parser.append("join?v=1&a=acct_abc)");
		const finalized = parser.finalize();
		for (const block of [...streamed.settled, ...finalized.blocks]) {
			if (block.kind === "paragraph") {
				for (const node of block.inlines) {
					expect(node.kind).not.toBe("link");
				}
			}
		}

		const html = await renderToHtmlString((h) =>
			MarkdownView(h, { snapshot: inlineSnap, theme: "light" }),
		);
		expect(html).toContain("Enroll now");
		expect(html).not.toContain("<a ");
		expect(html).not.toContain("hudson://");
	});

	test("GAP-018: sanitizers and mounts fail closed when DOMPurify is unavailable or throws", async () => {
		expect(globalThis.window).toBeUndefined();
		expect(await sanitizeHtml("<p><strong>hi</strong></p><script>alert(1)</script>")).toBe("");
		expect(await sanitizeMathHtml('<span class="katex">x</span><script>alert(1)</script>')).toBe(
			"",
		);
		expect(await sanitizeMermaidSvg('<svg viewBox="0 0 10 10"><text>ok</text></svg>')).toBe("");

		const headlessMath = await renderMath("a + b", true);
		expect(headlessMath.engine).toBe("fallback");
		expect(headlessMath.html).toContain("hudson-math-fallback");
		expect(headlessMath.html).not.toContain("<span");

		const headlessMermaid = await renderMermaid("graph TD; X-->Y;", "gap018-headless");
		expect(headlessMermaid.engine).toBe("fallback");
		expect(headlessMermaid.svg).toContain("hudson-mermaid-fallback");
		expect(headlessMermaid.svg).not.toContain("<svg");

		const headlessSrcdoc = await buildArtifactSrcdoc(
			"<h1>Secret</h1><script>window.__xss=1</script>",
			"dark",
		);
		expect(headlessSrcdoc).toContain("script-src 'none'");
		expect(headlessSrcdoc).not.toContain("script-src 'unsafe-inline'");
		expect(headlessSrcdoc).toContain("<body></body>");
		expect(headlessSrcdoc).not.toContain("<h1>Secret</h1>");

		await withHappyDomAsync(async () => {
			const unpoisonedMath = await renderMath("a + b", true);
			expect(unpoisonedMath.engine).toBe("katex");
			expect(unpoisonedMath.html).toContain("katex");
			expect((await renderMath("a + b", false)).engine).toBe("katex");
			expect((await renderMath("x + 1")).engine).toBe("katex");
			expect((await renderMath("y + 2")).engine).toBe("katex");
		});
		expect(await renderMath("a + b")).toEqual(headlessMath);
		expect((await renderMath("a + b", false)).engine).toBe("fallback");

		await withHappyDomAsync(async (win, doc) => {
			Object.defineProperty(win.document, "implementation", {
				get() {
					throw new Error("dompurify-unavailable");
				},
				configurable: true,
			});

			expect(await sanitizeHtml("<p>hi</p>")).toBe("");
			expect((await renderMath("a + b")).engine).toBe("fallback");
			expect(await sanitizeMermaidSvg('<svg viewBox="0 0 10 10"><text>ok</text></svg>')).toBe("");

			const snap = parseMarkdown("$$\nx + 1\n$$\n\n```mermaid\ngraph TD; A-->B\n```\n");
			const mathBlock = snap.blocks.find((b) => b.kind === "math_block");
			const mermaidBlock = snap.blocks.find((b) => b.kind === "mermaid_block");
			expect(mathBlock).toBeDefined();
			expect(mermaidBlock).toBeDefined();

			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const UnavailableHost = Html.component({
				name: "Gap018UnavailableHost",
				model: Schema.Null,
				message: Schema.String,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) =>
					h.div.children(
						MarkdownView(h, {
							snapshot: snap,
							renderedMathBlocks: mathBlock
								? {
										[mathBlock.id]: {
											formula: "x + 1",
											displayMode: true,
											html: '<span class="katex">x+1</span><img src=x onerror=alert(1)>',
											engine: "katex",
										},
									}
								: undefined,
							renderedMermaidBlocks: mermaidBlock
								? {
										[mermaidBlock.id]: {
											diagram: "graph TD; A-->B",
											svg: '<svg viewBox="0 0 10 10"><script>alert(1)</script><text>ok</text></svg>',
											engine: "mermaid",
										},
									}
								: undefined,
						}),
						ArtifactViewer(h, {
							viewerId: "gap018-unavail",
							title: "Unavailable",
							revision: 1,
							html: "<h1>Hello</h1><script>alert(1)</script>",
						}),
					),
			});

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(UnavailableHost, {}, root);
						yield* Effect.promise(() => flushMicrotasks(12));
						const mathEl = root.querySelector("[data-slot=md-math-block]");
						const mmdEl = root.querySelector("[data-slot=md-mermaid-block]");
						const iframe = root.querySelector("[data-slot=artifact-iframe]");
						expect(mathEl?.getAttribute("data-engine")).toBe("fallback");
						expect(mathEl?.innerHTML ?? "").not.toContain("<img");
						expect(mathEl?.innerHTML ?? "").not.toContain("onerror");
						expect(mathEl?.textContent ?? "").toContain("x + 1");
						expect(mmdEl?.getAttribute("data-engine")).toBe("fallback");
						expect(mmdEl?.innerHTML ?? "").not.toContain("<script");
						expect(mmdEl?.textContent ?? "").toContain("graph TD; A-->B");
						expect(iframe?.getAttribute("sandbox")).toBe("");
						expect(iframe?.getAttribute("srcdoc") ?? "").toContain("<body></body>");
						expect(iframe?.getAttribute("srcdoc") ?? "").not.toContain("<h1>Hello</h1>");
					}),
				),
			);
		});

		await withHappyDomAsync(async (win, doc) => {
			Object.defineProperty(win.document, "createNodeIterator", {
				value() {
					throw new Error("dompurify-sanitize-throw");
				},
				configurable: true,
			});

			expect(await sanitizeHtml("<p>hi</p>")).toBe("");
			expect((await renderMath("a + b", false)).engine).toBe("fallback");
			expect(await sanitizeMermaidSvg('<svg viewBox="0 0 10 10"><text>ok</text></svg>')).toBe("");

			const snap = parseMarkdown("$$\ny + 2\n$$\n\n```mermaid\ngraph TD; C-->D\n```\n");
			const mathBlock = snap.blocks.find((b) => b.kind === "math_block");
			const mermaidBlock = snap.blocks.find((b) => b.kind === "mermaid_block");
			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const ThrowingHost = Html.component({
				name: "Gap018ThrowingHost",
				model: Schema.Null,
				message: Schema.String,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) =>
					h.div.children(
						MarkdownView(h, {
							snapshot: snap,
							renderedMathBlocks: mathBlock
								? {
										[mathBlock.id]: {
											formula: "y + 2",
											displayMode: true,
											html: '<span class="katex">y+2</span><img src=x onerror=alert(1)>',
											engine: "katex",
										},
									}
								: undefined,
							renderedMermaidBlocks: mermaidBlock
								? {
										[mermaidBlock.id]: {
											diagram: "graph TD; C-->D",
											svg: '<svg viewBox="0 0 10 10"><script>alert(1)</script><text>ok</text></svg>',
											engine: "mermaid",
										},
									}
								: undefined,
						}),
						ArtifactViewer(h, {
							viewerId: "gap018-throw",
							title: "Throwing",
							revision: 1,
							html: "<h1>Thrown</h1>",
						}),
					),
			});

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(ThrowingHost, {}, root);
						yield* Effect.promise(() => flushMicrotasks(12));
						const mathEl = root.querySelector("[data-slot=md-math-block]");
						const mmdEl = root.querySelector("[data-slot=md-mermaid-block]");
						const iframe = root.querySelector("[data-slot=artifact-iframe]");
						expect(mathEl?.getAttribute("data-engine")).toBe("fallback");
						expect(mathEl?.innerHTML ?? "").not.toContain("<img");
						expect(mathEl?.innerHTML ?? "").not.toContain("onerror");
						expect(mmdEl?.getAttribute("data-engine")).toBe("fallback");
						expect(mmdEl?.innerHTML ?? "").not.toContain("<script");
						expect(iframe?.getAttribute("srcdoc") ?? "").toContain("<body></body>");
						expect(iframe?.getAttribute("srcdoc") ?? "").not.toContain("<h1>Thrown</h1>");
					}),
				),
			);
		});
	});

	test("GAP-018: DOMPurify retains benign formatting & KaTeX, strips mXSS/templates, and mounts strict ArtifactViewer", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			expect((await renderMath("a + b")).engine).toBe("katex");
			expect((await renderMath("a + b", false)).engine).toBe("katex");
			expect(await sanitizeHtml("<p><strong>hi</strong></p>")).toBe("<p><strong>hi</strong></p>");

			const tmplExpr = `$${"{1+1}"}`;
			const mxssPayload = `<noscript><p title="</noscript><img src=x onerror=alert(1)>"></p></noscript><p>Safe</p><p>{{7*7}}</p><p>${tmplExpr}</p>`;
			const cleanHtml = await sanitizeHtml(mxssPayload);
			expect(cleanHtml).not.toContain("<img");
			expect(cleanHtml).not.toContain("onerror");
			expect(cleanHtml).not.toContain("{{7*7}}");
			expect(cleanHtml).not.toContain(tmplExpr);
			expect(cleanHtml).toContain("Safe");

			const svgWithTemplate = `<svg viewBox="0 0 20 20"><g><rect width="10" height="10"></rect><text>ok</text><text>{{7*7}} ${tmplExpr}</text></g><foreignObject><div>bad</div></foreignObject></svg>`;
			const cleanSvg = await sanitizeMermaidSvg(svgWithTemplate);
			expect(cleanSvg).toContain("<svg");
			expect(cleanSvg).toContain("<rect");
			expect(cleanSvg).toContain("ok");
			expect(cleanSvg).not.toContain("<foreignObject");
			expect(cleanSvg).not.toContain("bad");
			expect(cleanSvg).not.toContain("{{7*7}}");
			expect(cleanSvg).not.toContain(tmplExpr);

			const mathRendered = await renderMath("\\frac{a}{b}", true);
			expect(mathRendered.engine).toBe("katex");
			expect(mathRendered.html).toContain("katex");
			expect(mathRendered.html).not.toContain("\\frac");
			expect(mathRendered.html).not.toContain("<script");

			const cleanMath = await sanitizeMathHtml(`${mathRendered.html}<script>alert(1)</script>`);
			expect(cleanMath).toContain("katex");
			expect(cleanMath).not.toContain("\\frac");
			expect(cleanMath).not.toContain("<script");

			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const LiveArtifactHost = Html.component({
				name: "Gap018LiveArtifactHost",
				model: Schema.Null,
				message: Schema.String,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) =>
					h.div.children(
						ArtifactViewer(h, {
							viewerId: "gap018-live-art",
							title: "Live Report",
							revision: 3,
							html: "<h1>Done</h1><script>window.__xss=1</script><img src=x onerror=alert(1)>",
						}),
					),
			});

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(LiveArtifactHost, {}, root);
						yield* Effect.promise(() => flushMicrotasks(12));
						const iframe = root.querySelector("[data-slot=artifact-iframe]");
						expect(iframe).not.toBeNull();
						expect(iframe?.getAttribute("sandbox")).toBe("");
						const srcdoc = iframe?.getAttribute("srcdoc") ?? "";
						expect(srcdoc).toContain("script-src 'none'");
						expect(srcdoc).not.toContain("script-src 'unsafe-inline'");
						expect(srcdoc).toContain("<h1>Done</h1>");
						expect(srcdoc).not.toContain("<script");
						expect(srcdoc).not.toContain("onerror");
					}),
				),
			);
		});
	});

	test("GAP-018: HtmlRenderFrameMount toggles inline -> external src -> same inline html and cancels pending srcdoc", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const root = doc.createElement("div");
			doc.body.appendChild(root);

			const ToggleFrameHost = Html.component({
				name: "Gap018ToggleFrameHost",
				model: Schema.Literals(["inline", "external", "rapid"]),
				message: Schema.Literals(["to-inline", "to-external", "to-rapid"]),
			}).make({
				init: () => "inline",
				update: (_$, msg) => {
					if (msg === "to-inline") return "inline";
					if (msg === "to-external") return "external";
					return "rapid";
				},
				view: (h, mode) =>
					h.div.children(
						h.button
							.attr("id", "mode-inline")
							.on("click", () => "to-inline")
							.children("Inline"),
						h.button
							.attr("id", "mode-external")
							.on("click", () => "to-external")
							.children("External"),
						h.button
							.attr("id", "mode-rapid")
							.on("click", () => "to-rapid")
							.children("Rapid"),
						HtmlRenderFrame(h, {
							viewerId: "gap018-toggle-frame",
							title: "Toggle Frame",
							sandboxOrigin: "https://apps.hudson.local",
							theme: "light",
							html:
								mode === "inline"
									? "<h1>SameHtml</h1>"
									: mode === "rapid"
										? "<h1>InFlightHtml</h1>"
										: undefined,
						}),
					),
			});

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(ToggleFrameHost, {}, root);
						const iframe = () => root.querySelector('[data-slot="html-render-iframe"]');
						const inlineReady = Effect.callback<void>((resume) => {
							const check = () => {
								if (!iframe()?.getAttribute("srcdoc")?.includes("<h1>SameHtml</h1>")) return;
								observer.disconnect();
								resume(Effect.void);
							};
							const observer = new win.MutationObserver(check);
							observer.observe(win.document.body, {
								subtree: true,
								childList: true,
								attributeFilter: ["srcdoc"],
								attributes: true,
							});
							check();
							return Effect.sync(() => observer.disconnect());
						}).pipe(Effect.timeout("5 seconds"));
						yield* inlineReady;
						const inlineBtn = root.querySelector("#mode-inline") as HTMLButtonElement | null;
						const externalBtn = root.querySelector("#mode-external") as HTMLButtonElement | null;
						const rapidBtn = root.querySelector("#mode-rapid") as HTMLButtonElement | null;

						expect(iframe()?.getAttribute("sandbox")).toBe("");
						expect(iframe()?.getAttribute("srcdoc") ?? "").toContain("<h1>SameHtml</h1>");
						expect(iframe()?.getAttribute("srcdoc") ?? "").toContain("script-src 'none'");

						externalBtn?.click();
						yield* Effect.promise(() => flushMicrotasks(12));
						expect(iframe()?.getAttribute("sandbox")).toBe("allow-scripts");
						expect(iframe()?.getAttribute("src")).toBe("https://apps.hudson.local/html-frame.html");
						expect(iframe()?.hasAttribute("srcdoc")).toBe(false);

						inlineBtn?.click();
						yield* inlineReady;
						expect(iframe()?.getAttribute("sandbox")).toBe("");
						expect(iframe()?.getAttribute("srcdoc") ?? "").toContain("<h1>SameHtml</h1>");

						externalBtn?.click();
						yield* Effect.promise(() => flushMicrotasks(12));
						expect(iframe()?.hasAttribute("srcdoc")).toBe(false);

						rapidBtn?.click();
						yield* Effect.promise(() => Promise.resolve());
						expect(iframe()?.getAttribute("srcdoc") ?? "").toContain("<body></body>");
						expect(iframe()?.getAttribute("srcdoc") ?? "").not.toContain("<h1>InFlightHtml</h1>");
						externalBtn?.click();
						yield* Effect.promise(() => flushMicrotasks(12));
						expect(iframe()?.getAttribute("sandbox")).toBe("allow-scripts");
						expect(iframe()?.getAttribute("src")).toBe("https://apps.hudson.local/html-frame.html");
						expect(iframe()?.hasAttribute("srcdoc")).toBe(false);
						expect((iframe() as HTMLIFrameElement | null)?.srcdoc ?? "").toBe("");
					}),
				),
			);
		});
	});

	test("Plan 037: plaintext, text, and empty code fences/viewers use fallback without booting Shiki", async () => {
		const probe = Bun.spawnSync({
			cmd: [
				process.execPath,
				"-e",
				`
				import { plugin } from "bun";
				import * as HtmlServer from "@effect/ui/html/HtmlServer";
				import * as Html from "@effect/ui/html/Html";
				import * as Effect from "effect/Effect";
				import * as Schema from "effect/Schema";
				plugin({
					name: "fail-on-shiki",
					setup(build) {
						build.onResolve({ filter: /^shiki$/ }, () => {
							throw new Error("SHIKI_SHOULD_NOT_LOAD");
						});
					},
				});
				const elements = await import("./src/index.ts");
				const rText = await elements.highlightCode("alpha\\nbeta", "text", "dark");
				const rPlain = await elements.highlightCode("gamma", "plaintext", "light");
				const rEmpty = await elements.highlightCode("", "typescript", "dark");
				if (rText.engine !== "fallback" || rPlain.engine !== "fallback" || rEmpty.engine !== "fallback") {
					throw new Error("expected fallback engine");
				}
				const mdSnap = elements.parseMarkdown("\`\`\`text\\nhello\\n\`\`\`\\n\\n\`\`\`plaintext\\nworld\\n\`\`\`\\n");
				const SsrHost = Html.component({
					name: "Plan037PlaintextSsrHost",
					model: Schema.Null,
					message: Schema.String,
				}).make({
					init: () => null,
					update: ($) => $.model,
					view: (h) => elements.MarkdownView(h, { snapshot: mdSnap, theme: "dark" }),
				});
				const { html: mdHtml } = await Effect.runPromise(
					Effect.scoped(HtmlServer.renderToHtml(SsrHost, {})),
				);
				if (!mdHtml.includes("hello") || !mdHtml.includes("world")) {
					throw new Error("missing plaintext fence output");
				}
				`,
			],
			cwd: resolve(import.meta.dir, ".."),
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(probe.stderr.toString()).not.toContain("SHIKI_SHOULD_NOT_LOAD");
		expect(probe.exitCode).toBe(0);

		await withHappyDomAsync(async (_win, doc) => {
			const root = doc.createElement("div");
			doc.body.appendChild(root);
			const Host = Html.component({
				name: "Plan037PlaintextViewerHost",
				model: Schema.Null,
				message: Schema.String,
			}).make({
				init: () => null,
				update: ($) => $.model,
				view: (h) =>
					h.div.children(
						CodeViewer(h, { code: "line 1", lang: "text", theme: "dark" }),
						CodeViewer(h, { code: "line 2", lang: "plaintext", theme: "dark" }),
						CodeViewer(h, { code: "", lang: "typescript", theme: "dark" }),
					),
			});
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* BrowserHost.mountEffect(Host, {}, root);
						yield* Effect.promise(() => flushMicrotasks(12));
						const pres = Array.from(root.querySelectorAll('[data-slot="code-viewer-pre"]'));
						expect(pres.length).toBe(3);
						for (const pre of pres) {
							expect(pre.getAttribute("data-highlight-engine")).toBe("fallback");
						}
					}),
				),
			);
		});
	});

	test("Plan 037: IncrementalMarkdownParser caches revision snapshots lazily and preserves retained blocks across 500 inline tokens", () => {
		const parser = createIncrementalMarkdownParser();
		parser.append("# Heading\n\nSettled paragraph.\n\n");
		const early = parser.append("tok_0 ");
		expect(parser.snapshot()).toBe(early);
		const earlyBlocks = early.blocks;
		const earlyLen = earlyBlocks.length;
		expect(earlyLen).toBe(3);

		let full = "# Heading\n\nSettled paragraph.\n\ntok_0 ";
		let prev = early;
		for (let i = 1; i <= 500; i += 1) {
			const delta = `tok_${i} `;
			full += delta;
			const next = parser.append(delta);
			expect(next.settled[0]).toBe(early.settled[0]);
			expect(next.settled[1]).toBe(early.settled[1]);
			prev = next;
		}
		expect(prev.blocks).not.toBe(earlyBlocks);
		expect(earlyBlocks.length).toBe(earlyLen);
		expect(earlyBlocks[2]?.kind === "paragraph" ? earlyBlocks[2].text : "").toBe("tok_0");

		const finalized = parser.finalize();
		expect(parser.snapshot()).toBe(finalized);
		const reference = parseMarkdown(full);
		expect(markdownSnapshotToPlainText(finalized)).toBe(markdownSnapshotToPlainText(reference));
		expect(finalized.blocks.length).toBe(reference.blocks.length);
		expect(finalized.blocks.map((b) => b.kind)).toEqual(reference.blocks.map((b) => b.kind));
	});

	test("P3 perf polish: unclosed inline delimiters scale linearly up to MAX_UNCLOSED_TAIL_CHARS with exact parsing parity", () => {
		const nestedTicks = parseMarkdown("x ````foo``bar");
		const nestedKinds =
			nestedTicks.blocks[0]?.kind === "paragraph"
				? nestedTicks.blocks[0].inlines.map((n) => n.kind)
				: [];
		expect(nestedKinds).toEqual(["text", "code", "text"]);
		expect(markdownSnapshotToPlainText(nestedTicks)).toBe("x ``foobar");

		const refBracketCheck = parseMarkdown("[foo [bar][missing]");
		expect(markdownSnapshotToPlainText(refBracketCheck)).toBe("[foo [bar][missing]");

		const unclosedFixtures = [
			(n: number) => "[x ".repeat(Math.floor(n / 3)),
			(n: number) => "[a](x ".repeat(Math.floor(n / 6)),
			(n: number) => "![a ".repeat(Math.floor(n / 4)),
			(n: number) => "`a ".repeat(Math.floor(n / 3)),
			(n: number) => `x ${"`".repeat(4)}${"a".repeat(Math.max(0, n - 6))}`,
			(n: number) => `x ${"`".repeat(Math.min(100, Math.floor(n / 4)))}x\``,
			(n: number) => "$a ".repeat(Math.floor(n / 3)),
			(n: number) => "**a ".repeat(Math.floor(n / 4)),
			(n: number) => "__a ".repeat(Math.floor(n / 4)),
			(n: number) => "~~a ".repeat(Math.floor(n / 4)),
			(n: number) => "*a ".repeat(Math.floor(n / 3)),
			(n: number) => "_a ".repeat(Math.floor(n / 3)),
		];

		for (const make of unclosedFixtures) {
			expect(
				markdownSnapshotToPlainText(parseMarkdown(make(MAX_UNCLOSED_TAIL_CHARS))).length,
			).toBeGreaterThan(0);
		}
		const parseBatch = (size: number) => {
			for (let pass = 0; pass < 4; pass += 1) {
				for (const make of unclosedFixtures) parseMarkdown(make(size));
			}
		};
		expect(
			growthExponent(parseBatch, MAX_UNCLOSED_TAIL_CHARS / 4, MAX_UNCLOSED_TAIL_CHARS, 5),
		).toBeLessThan(LINEAR_GROWTH_MAX_EXPONENT);

		const streamParser = createIncrementalMarkdownParser();
		const streamInput = `${"*unclosed ".repeat(1_800)}tail`;
		expect(streamInput.length).toBeLessThan(MAX_UNCLOSED_TAIL_CHARS);
		const streamStart = performance.now();
		for (let idx = 0; idx < streamInput.length; idx += 250) {
			streamParser.append(streamInput.slice(idx, idx + 250));
		}
		const streamed = streamParser.finalize();
		const streamElapsed = performance.now() - streamStart;
		expect(streamElapsed).toBeLessThan(200);
		expect(markdownSnapshotToPlainText(streamed)).toBe(
			markdownSnapshotToPlainText(parseMarkdown(streamInput)),
		);
	});

	test("copied Markdown preserves identifiers and removes only intentional emphasis across stream boundaries", () => {
		const names = "max_output_tokens call__with__id _lead_name 東京_大阪_京都 𐐀_𐐀_𐐀 é_x_y";
		const source = `Tools: ${names}. _read_file_, __write_file__ and [more_names_here](/docs).`;
		const expected = `Tools: ${names}. read_file, write_file and more_names_here.`;
		expect(markdownSnapshotToPlainText(parseMarkdown(source))).toBe(expected);
		for (let at = 1; at < source.length; at++) {
			const parser = createIncrementalMarkdownParser();
			parser.append(source.slice(0, at));
			expect(markdownSnapshotToPlainText(parser.append(source.slice(at)))).toBe(expected);
			expect(markdownSnapshotToPlainText(parser.finalize())).toBe(expected);
		}
	});

	test("copying a streamed web excerpt preserves the spaces around a link and literal backticks in code", () => {
		const source = "Read [the sequel](/next) now. Use `` `title` `` or `   label   `. Blank `  `.";
		const copied = "Read the sequel now. Use `title` or   label  . Blank   .";
		expect(markdownSnapshotToPlainText(parseMarkdown(source))).toBe(copied);
		for (let at = 1; at < source.length; at++) {
			const parser = createIncrementalMarkdownParser();
			parser.append(source.slice(0, at));
			expect(markdownSnapshotToPlainText(parser.append(source.slice(at)))).toBe(copied);
			expect(markdownSnapshotToPlainText(parser.finalize())).toBe(copied);
		}
	});

	test("a long Markdown page preserves every linked section and scales linearly with the section count", () => {
		const section = "## Tokyo 🧭\n\n**Title** [Destination](/guide/東京)\n\n";
		const parsePage = (count: number) => parseMarkdown(`${section.repeat(count)}End 🏁`);
		const page = parsePage(2_000);
		const copied = markdownSnapshotToPlainText(page);
		expect(page.blocks.length).toBe(4_001);
		expect(copied.split("Destination")).toHaveLength(2_001);
		expect(copied.endsWith("End 🏁")).toBe(true);
		expect(growthExponent(parsePage, 250, 2_000, 3)).toBeLessThan(LINEAR_GROWTH_MAX_EXPONENT);

		const stream = createIncrementalMarkdownParser();
		const first = stream.append(section.repeat(250));
		stream.append(section.repeat(1_750));
		stream.append("End 🏁");
		expect(markdownSnapshotToPlainText(stream.finalize())).toBe(copied);
		expect(first.settled).toHaveLength(500);
		expect(markdownSnapshotToPlainText(first).split("Destination")).toHaveLength(251);
	});

	test("GAP-P3-P3: >20K unclosed-delimiter streaming, retroactive formatting past 20K, and bounded parser cache scale linearly", () => {
		clearMarkdownParserCache();
		const bt = String.fromCharCode(96);

		const unclosedFixtures = [
			(n: number) => "[x ".repeat(Math.floor(n / 3)),
			(n: number) => "[a](x ".repeat(Math.floor(n / 6)),
			(n: number) => "![a ".repeat(Math.floor(n / 4)),
			(n: number) => `${bt}a `.repeat(Math.floor(n / 3)),
			(n: number) => `x ${bt.repeat(4)}${"a".repeat(Math.max(0, n - 6))}`,
			(n: number) => `x ${bt.repeat(Math.min(140, Math.floor(n / 4)))}x${bt}`,
			(n: number) => "$a ".repeat(Math.floor(n / 3)),
			(n: number) => "**a ".repeat(Math.floor(n / 4)),
			(n: number) => "__a ".repeat(Math.floor(n / 4)),
			(n: number) => "~~a ".repeat(Math.floor(n / 4)),
			(n: number) => "*a ".repeat(Math.floor(n / 3)),
			(n: number) => "_a ".repeat(Math.floor(n / 3)),
		];

		for (const make of unclosedFixtures) {
			expect(markdownSnapshotToPlainText(parseMarkdown(make(40_000))).length).toBeGreaterThan(0);
		}
		const parseBatch = (size: number) => {
			for (const make of unclosedFixtures) parseMarkdown(make(size));
		};
		expect(growthExponent(parseBatch, 25_000, 100_000, 5)).toBeLessThan(LINEAR_GROWTH_MAX_EXPONENT);

		let manyBackticks = "x ";
		for (let len = 3; len <= 102; len += 1) {
			manyBackticks += `${bt.repeat(len)} `;
		}
		manyBackticks += "a".repeat(26_000);
		const btStart = performance.now();
		const btSnap = parseMarkdown(manyBackticks);
		const btElapsed = performance.now() - btStart;
		expect(btElapsed).toBeLessThan(200);
		expect(markdownSnapshotToPlainText(btSnap).length).toBeGreaterThan(26_000);

		const streamParser = createIncrementalMarkdownParser();
		const streamUnit = "**unclosed *item [link ~~del ";
		const longUnclosed = `${streamUnit.repeat(1_150)}tail`;
		expect(longUnclosed.length).toBeGreaterThan(30_000);
		expect(longUnclosed.length).toBeLessThan(40_000);

		const streamStart = performance.now();
		let sawSettledPast20k = false;
		for (let idx = 0; idx < longUnclosed.length; idx += 250) {
			const snap = streamParser.append(longUnclosed.slice(idx, idx + 250));
			if (snap.tail !== null) {
				expect(snap.tail.raw.length).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_CHARS);
			}
			if (snap.length > MAX_UNCLOSED_TAIL_CHARS && snap.settled.length >= 1) {
				sawSettledPast20k = true;
			}
		}
		const finalizedStream = streamParser.finalize();
		const streamElapsed = performance.now() - streamStart;
		expect(sawSettledPast20k).toBe(true);
		expect(streamElapsed).toBeLessThan(350);
		expect(finalizedStream.settled.length).toBeGreaterThanOrEqual(2);
		for (const block of finalizedStream.settled) {
			expect(block.raw.length).toBeLessThanOrEqual(MAX_UNCLOSED_TAIL_CHARS);
		}
		expect(markdownSnapshotToPlainText(finalizedStream)).toBe(
			markdownSnapshotToPlainText(parseMarkdown(longUnclosed)),
		);

		const retroParser = createIncrementalMarkdownParser();
		const beforeDef = retroParser.append("See [retro link][ref_past_20k] for details.\n\n");
		expect(beforeDef.settled[0]?.kind).toBe("paragraph");
		if (beforeDef.settled[0]?.kind === "paragraph") {
			expect(beforeDef.settled[0].inlines.some((node) => node.kind === "link")).toBe(false);
		}
		const fillerUnit = "**unclosed ";
		const filler = `${fillerUnit.repeat(2_500)}\n\n`;
		expect(filler.length).toBeGreaterThan(25_000);
		for (let idx = 0; idx < filler.length; idx += 1_000) {
			retroParser.append(filler.slice(idx, idx + 1_000));
		}
		const afterDef = retroParser.append("[ref_past_20k]: https://example.com/retro-20k\n");
		const finalRetro = retroParser.finalize();
		expect(afterDef.settled[0]?.kind).toBe("paragraph");
		if (finalRetro.settled[0]?.kind === "paragraph") {
			const retroLink = finalRetro.settled[0].inlines.find((node) => node.kind === "link");
			expect(retroLink).toBeDefined();
			if (retroLink?.kind === "link") {
				expect(retroLink.href).toBe("https://example.com/retro-20k");
			}
		}

		const cacheStart = performance.now();
		const cacheUnit = "*open ";
		const padding25k = `${cacheUnit.repeat(4_200)}end`;
		expect(padding25k.length).toBeGreaterThan(25_000);
		for (let i = 0; i < 280; i += 1) {
			const key = `gap-p3-p3-cache-${i}`;
			const prefix = `Item ${i}: `;
			const partial = resolveCachedMarkdownSnapshot(
				key,
				`${prefix}${padding25k.slice(0, 12_000)}`,
				true,
			);
			expect(partial.finalized).toBe(false);
			const done = resolveCachedMarkdownSnapshot(key, `${prefix}${padding25k}`, false);
			expect(done.finalized).toBe(true);
		}
		const evictedKey = "gap-p3-p3-cache-0";
		const evictedUnit = "**stream ";
		const evictedDoc = `See [reused][r0]\n\n${evictedUnit.repeat(3_000)}\n\n[r0]: https://example.com/evicted\n`;
		expect(evictedDoc.length).toBeGreaterThan(27_000);
		const evictedSnap = resolveCachedMarkdownSnapshot(evictedKey, evictedDoc, false);
		expect(evictedSnap.finalized).toBe(true);
		expect(evictedSnap.settled[0]?.kind).toBe("paragraph");
		if (evictedSnap.settled[0]?.kind === "paragraph") {
			const link = evictedSnap.settled[0].inlines.find((node) => node.kind === "link");
			expect(link?.kind === "link" ? link.href : "").toBe("https://example.com/evicted");
		}
		expect(performance.now() - cacheStart).toBeLessThan(2_500);

		clearMarkdownParserCache();
	});
});
