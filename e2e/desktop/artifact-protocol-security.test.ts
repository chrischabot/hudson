import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildOfflineBriefHtml,
	createOptimisticBriefStateStore,
	formatBriefFilename,
} from "@hudson/app/brief/bar";
import {
	detectBriefFormat,
	detectMarkdownRecoveryConflict,
	splitBriefBody,
} from "@hudson/app/brief/html-sync";
import { openPageStorage, PAGE_STORAGE_CAP_BYTES } from "@hudson/store/page-storage";
import * as Effect from "effect/Effect";
import { chromium } from "playwright";
import {
	ARTIFACT_INDEX_PATH,
	ARTIFACT_STATE_PATH,
	createArtifactProtocolService,
	parseArtifactUrl,
} from "../../apps/desktop/src/artifact-protocol.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

async function buildBrowserScript(entryPath: string): Promise<string> {
	const out = await Bun.build({
		entrypoints: [entryPath],
		target: "browser",
		format: "esm",
	});
	if (!out.success || !out.outputs[0]) {
		throw new Error(`Failed bundling ${entryPath}: ${out.logs.join("\n")}`);
	}
	return out.outputs[0].text();
}

describe("Wave 3 desktop artifact protocol security, PageStorage, BriefBar, PdfToolbar & ZoomLightbox", () => {
	test("hudson-artifact:// isolates per-session origins, enforces one-shot HTML + CSP + PageStorage 64 KiB cap, and guards PDF slices", async () => {
		const dir = makeTempDir("hh-artifact-proto-");
		const docRoot = join(dir, "workspace");
		const assetsDir = join(docRoot, "assets");
		const dbPath = join(dir, "page-storage.sqlite");
		mkdirSync(assetsDir, { recursive: true });
		const docA = join(docRoot, "brief-a.html");
		const docB = join(docRoot, "brief-b.html");
		const imgPath = join(assetsDir, "chart.png");
		writeFileSync(docA, "<!doctype html><html><body><h1>Brief A</h1></body></html>");
		writeFileSync(docB, "<!doctype html><html><body><h1>Brief B</h1></body></html>");
		writeFileSync(imgPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const pageStorage = yield* openPageStorage(dbPath);
					const proto = yield* createArtifactProtocolService({ storage: pageStorage });

					const sessA = yield* proto.registerSession({
						sessionId: "sess-alpha",
						hostId: "host_1",
						threadId: "thr_alpha",
						documentPath: docA,
						allowedRoot: docRoot,
						htmlBytes: new TextEncoder().encode("<html><body>Alpha</body></html>"),
						interactive: true,
						allowImages: true,
						readAsset: async (rel) =>
							rel === "assets/chart.png"
								? {
										mimeType: "image/png",
										bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
									}
								: null,
					});
					const sessB = yield* proto.registerSession({
						sessionId: "sess-beta",
						hostId: "host_1",
						threadId: "thr_beta",
						documentPath: docB,
						allowedRoot: docRoot,
						htmlBytes: new TextEncoder().encode("<html><body>Beta</body></html>"),
						isRichHtmlBrief: true,
						windowsWebview: true,
					});

					expect(sessA.origin).toBe("hudson-artifact://sess-alpha");
					expect(sessB.origin).toBe("http://hudson-artifact.sess-beta.localhost");
					expect(parseArtifactUrl(`${sessA.origin}${ARTIFACT_INDEX_PATH}`)?.sessionId).toBe(
						"sess-alpha",
					);
					expect(parseArtifactUrl("hudson-artifact://user:pass@sess-alpha/")).toBeNull();

					const firstHtml = yield* proto.serveRequest(new Request(sessA.entryUrl));
					expect(firstHtml.status).toBe(200);
					const csp = firstHtml.headers.get("Content-Security-Policy") ?? "";
					expect(csp).toContain("default-src 'none'");
					expect(csp).toContain("frame-src 'none'");
					expect(csp).toContain("form-action 'none'");
					expect(csp).toContain("base-uri 'none'");
					expect(firstHtml.headers.get("X-Content-Type-Options")).toBe("nosniff");
					expect(firstHtml.headers.get("Cache-Control")).toBe("no-store");
					expect(firstHtml.headers.get("Referrer-Policy")).toBe("no-referrer");
					expect(firstHtml.headers.get("X-Hudson-Content-Sha256")).toBe(sessA.sha256);
					expect(yield* Effect.promise(() => firstHtml.text())).toContain("Alpha");

					const secondHtml = yield* proto.serveRequest(new Request(sessA.entryUrl));
					expect(secondHtml.status).toBe(410);

					const imageOk = yield* proto.serveRequest(
						new Request(`${sessA.origin}/__doc__/assets/chart.png`),
					);
					expect(imageOk.status).toBe(200);
					expect(imageOk.headers.get("Content-Type")).toBe("image/png");

					const briefAssetBlocked = yield* proto.serveRequest(
						new Request(`${sessB.origin}/__doc__/assets/chart.png`),
					);
					expect(briefAssetBlocked.status).toBe(403);

					const decodedReadPaths: string[] = [];
					const sessTraversal = yield* proto.registerSession({
						sessionId: "sess-traversal",
						hostId: "host_1",
						threadId: "thr_traversal",
						documentPath: docA,
						allowedRoot: docRoot,
						htmlBytes: new TextEncoder().encode("<html></html>"),
						interactive: true,
						allowImages: true,
						readAsset: async (rel) => {
							decodedReadPaths.push(rel);
							return {
								mimeType: "image/png",
								bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
							};
						},
					});
					const encodedTraversal = yield* proto.serveRequest(
						new Request(`${sessTraversal.origin}/__doc__/..%2f..%2fetc/passwd`),
					);
					expect(encodedTraversal.status).not.toBe(200);
					expect(decodedReadPaths).toEqual([]);

					const saveRes = yield* proto.serveRequest(
						new Request(`${sessA.origin}${ARTIFACT_STATE_PATH}`, {
							method: "POST",
							body: JSON.stringify({ scroll: "420", filter: "active" }),
						}),
					);
					expect(saveRes.status).toBe(200);

					const readARes = yield* proto.serveRequest(new Request(sessA.stateUrl));
					expect(readARes.status).toBe(200);
					expect(yield* Effect.promise(() => readARes.json())).toEqual({
						scroll: "420",
						filter: "active",
					});

					const readBRes = yield* proto.serveRequest(new Request(sessB.stateUrl));
					expect(readBRes.status).toBe(200);
					expect(yield* Effect.promise(() => readBRes.json())).toEqual({});

					const oversizedPayload = JSON.stringify({
						blob: "x".repeat(PAGE_STORAGE_CAP_BYTES + 64),
					});
					const tooBigRes = yield* proto.serveRequest(
						new Request(sessA.stateUrl, { method: "POST", body: oversizedPayload }),
					);
					expect(tooBigRes.status).toBe(413);

					const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF");
					yield* proto.registerPdfDocument({
						sessionId: "sess-alpha",
						revision: 2,
						bytes: pdfBytes,
					});
					const slice1 = yield* proto.readPdfSlice({
						sessionId: "sess-alpha",
						offset: 0,
						length: 16,
						expectedRevision: 2,
						expectedTotalBytes: pdfBytes.byteLength,
					});
					expect(slice1.bytes.byteLength).toBe(16);
					expect(slice1.eof).toBe(false);
					const slice2 = yield* proto.readPdfSlice({
						sessionId: "sess-alpha",
						offset: 16,
						length: 64,
						expectedRevision: 2,
					});
					expect(slice2.eof).toBe(true);
					expect(Buffer.concat([slice1.bytes, slice2.bytes]).toString("utf8")).toBe(
						"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF",
					);

					const staleExit = yield* Effect.exit(
						proto.readPdfSlice({
							sessionId: "sess-alpha",
							offset: 0,
							length: 8,
							expectedRevision: 1,
						}),
					);
					expect(staleExit._tag).toBe("Failure");

					const removed = yield* proto.disposeThreadSessions("thr_alpha");
					expect(removed).toBe(1);
					const afterDispose = yield* pageStorage.getState({
						hostId: "host_1",
						threadId: "thr_alpha",
						documentPath: docA,
						allowedRoot: docRoot,
					});
					expect(afterDispose).toEqual({});
				}),
			),
		);
	});

	test("BriefBar optimistic state, 4-pass offline HTML sanitization, DocumentOutline, PdfToolbar & ZoomLightbox run cleanly in Chromium", async () => {
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const legacyStorageData = new Map<string, string>([
			[
				"hudson-brief-state:host_1",
				JSON.stringify({ br_1: { read: true, archived: false, updatedAtMs: 1_000 } }),
			],
		]);
		const store = createOptimisticBriefStateStore({
			fallbackConcurrency: 3,
			now: () => 5_000,
			mutate: async (method, params) => {
				calls.push({ method, params });
				if (method === "brief.setStates") {
					throw new Error("batch unsupported");
				}
				return { ok: true };
			},
			storage: {
				getItem: (key) => legacyStorageData.get(key) ?? null,
				setItem: (key, value) => legacyStorageData.set(key, value),
			},
		});

		expect(store.resolve("host_1", "br_1").read).toBe(true);
		await store.setStates("host_1", [
			{ briefId: "br_1", read: true, archived: true },
			{ briefId: "br_2", read: true, archived: false },
			{ briefId: "br_3", read: false, archived: true },
		]);
		expect(calls.filter((c) => c.method === "brief.setStates")).toHaveLength(1);
		expect(calls.filter((c) => c.method === "brief.setState")).toHaveLength(3);
		expect(JSON.parse(legacyStorageData.get("hudson-brief-state:host_1") ?? "{}")).toEqual({});

		const dirtyHtml = `<!doctype html><html><body>
			<h1>Daily Brief</h1>
			<script>window.pwned = true;</script>
			<iframe src="https://evil.invalid"></iframe>
			<a href="javascript:alert(1)" onclick="steal()">Click</a>
			<section data-hudson-questions><h3>Ship today?</h3><button>Yes</button><button>Hold</button></section>
			<table><tr><th>Metric</th><th>Value</th></tr><tr><td>SLO</td><td>99.9%</td></tr></table>
		</body></html>`;
		expect(detectBriefFormat(dirtyHtml)).toBe("html");
		const split = splitBriefBody(dirtyHtml);
		expect(split.markdown).toContain("# Daily Brief");
		expect(split.markdown).toContain("| Metric | Value |");
		expect(split.markdown).not.toContain("window.pwned");

		const cleanDoc = await buildOfflineBriefHtml(dirtyHtml, "Daily Brief");
		expect(cleanDoc).toContain("Content-Security-Policy");
		expect(cleanDoc).toContain("hudson-exported-questions");
		expect(cleanDoc).not.toContain("<script");
		expect(cleanDoc).not.toContain("<iframe");
		expect(cleanDoc).not.toContain("onclick");
		expect(cleanDoc).not.toContain("javascript:");
		expect(
			formatBriefFilename("Q4 Launch: Revenue & Risk / Review", Date.UTC(2026, 11, 20), "html"),
		).toBe("2026-12-20-q4-launch-revenue-risk-review.html");
		expect(
			detectMarkdownRecoveryConflict({
				storedHtml: "<html><body><h1>Custom</h1></body></html>",
				storedFallbackMarkdown: "# Old",
				currentMarkdown: "# Edited",
			}).hasConflict,
		).toBe(true);

		const outlineJs = await buildBrowserScript(
			join(REPO_ROOT, "packages/elements/src/document-outline.ts"),
		);
		const zoomJs = await buildBrowserScript(
			join(REPO_ROOT, "packages/elements/src/zoom-lightbox.ts"),
		);
		const browser = await chromium.launch({ channel: "chromium" });
		try {
			const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
			await page.route("https://hudson.local/**", (route) => {
				const path = new URL(route.request().url()).pathname;
				if (path === "/outline.js") {
					return route.fulfill({ body: outlineJs, contentType: "application/javascript" });
				}
				if (path === "/zoom.js") {
					return route.fulfill({ body: zoomJs, contentType: "application/javascript" });
				}
				return route.fulfill({
					body: "<!doctype html><html><body></body></html>",
					contentType: "text/html",
				});
			});
			await page.goto("https://hudson.local/doc", { waitUntil: "domcontentloaded" });

			const outcome = await page.evaluate(async () => {
				const outlinePath = "/outline.js";
				const zoomPath = "/zoom.js";
				const outline = (await import(outlinePath)) as {
					shouldActivateOutline: (n: number, w: number) => boolean;
					clampOutlineWidth: (d: number, w: number) => number;
					computeActiveHeadingId: (
						hs: readonly { id: string; level: 1 | 2 | 3; text: string; offsetTop: number }[],
						s: number,
					) => string | null;
					isWithinDiagonalBridge: (
						p: { x: number; y: number },
						n: { x: number; y: number },
						r: { left: number; top: number; right: number; bottom: number },
					) => boolean;
					attachAdaptivePdfToolbar: (
						el: HTMLElement,
						opts: { onOverflowChange: (collapsed: boolean) => void },
					) => () => void;
				};
				const zoom = (await import(zoomPath)) as {
					isAllowedExternalRasterImage: (v: string) => boolean;
					sharedNaturalSizeCache: {
						set: (k: string, w: number, h: number) => void;
						get: (k: string) => { width: number; height: number } | undefined;
					};
					createZoomPanController: (opts: {
						baseWidth: number;
						baseHeight: number;
						onClose: () => void;
					}) => {
						attachTarget: (el: HTMLElement) => void;
						handleWheel: (ev: {
							deltaX: number;
							deltaY: number;
							clientX: number;
							clientY: number;
						}) => string;
						flushNow: () => void;
						handleKeyDown: (k: string) => string | null;
						dispose: () => void;
					};
				};

				const toolbar = document.createElement("div");
				toolbar.style.width = "420px";
				const actions = document.createElement("div");
				actions.setAttribute("data-slot", "pdf-toolbar-actions");
				toolbar.appendChild(actions);
				document.body.appendChild(toolbar);

				let collapsedSeen = false;
				const detachToolbar = outline.attachAdaptivePdfToolbar(toolbar, {
					onOverflowChange: (c) => {
						collapsedSeen = c;
					},
				});
				const collapsedAttr = toolbar.getAttribute("data-collapsed");
				detachToolbar();

				const imgTarget = document.createElement("div");
				document.body.appendChild(imgTarget);
				let closed = false;
				const z = zoom.createZoomPanController({
					baseWidth: 800,
					baseHeight: 600,
					onClose: () => {
						closed = true;
					},
				});
				z.attachTarget(imgTarget);
				const wheelMode = z.handleWheel({ deltaX: 0, deltaY: -120, clientX: 200, clientY: 150 });
				z.flushNow();
				const zoomScale = Number(imgTarget.getAttribute("data-zoom-scale"));
				const keyAction = z.handleKeyDown("Escape");
				z.dispose();

				zoom.sharedNaturalSizeCache.set("img_1", 1920, 1080);

				return {
					activateOk: outline.shouldActivateOutline(3, 1_020),
					activateTooFew: outline.shouldActivateOutline(2, 1_200),
					activateTooNarrow: outline.shouldActivateOutline(5, 900),
					clampedWidth: outline.clampOutlineWidth(420, 960),
					activeHeading: outline.computeActiveHeadingId(
						[
							{ id: "h1", level: 1, text: "Intro", offsetTop: 0 },
							{ id: "h2", level: 2, text: "Details", offsetTop: 300 },
						],
						310,
					),
					diagonalOk: outline.isWithinDiagonalBridge(
						{ x: 36, y: 120 },
						{ x: 48, y: 132 },
						{ left: 40, top: 80, right: 244, bottom: 260 },
					),
					pngAllowed: zoom.isAllowedExternalRasterImage("diagram.png"),
					svgBlocked: zoom.isAllowedExternalRasterImage("vector.svg"),
					cachedSize: zoom.sharedNaturalSizeCache.get("img_1"),
					collapsedSeen,
					collapsedAttr,
					wheelMode,
					zoomScale,
					keyAction,
					closed,
				};
			});

			expect(outcome.activateOk).toBe(true);
			expect(outcome.activateTooFew).toBe(false);
			expect(outcome.activateTooNarrow).toBe(false);
			expect(outcome.clampedWidth).toBe(320);
			expect(outcome.activeHeading).toBe("h2");
			expect(outcome.diagonalOk).toBe(true);
			expect(outcome.pngAllowed).toBe(true);
			expect(outcome.svgBlocked).toBe(false);
			expect(outcome.cachedSize).toEqual({ width: 1920, height: 1080 });
			expect(outcome.collapsedSeen).toBe(true);
			expect(outcome.collapsedAttr).toBe("true");
			expect(outcome.wheelMode).toBe("zoom");
			expect(outcome.zoomScale).toBeGreaterThan(1);
			expect(outcome.keyAction).toBe("close");
			expect(outcome.closed).toBe(true);
		} finally {
			await browser.close();
		}
	});
});
