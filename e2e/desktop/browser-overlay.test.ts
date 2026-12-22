import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MediaCapture, MediaCaptureLive } from "@hudson/agent/media-capture";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { chromium } from "playwright";
import {
	type AttachedArtifactWorldPayload,
	normalizeBrowserUrl,
	rectsIntersect,
} from "../../apps/desktop/src/browser-view.ts";
import { createDesktopMainCoordinator } from "../../apps/desktop/src/main.ts";
import {
	PREVIEW_FIND_HIGHLIGHT_CAP,
	PREVIEW_SELECTION_MAX_BYTES,
	type PreviewWorldEvent,
} from "../../apps/desktop/src/preview-world.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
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

describe("Wave 3 BrowserPage overlay, PreviewWorld isolation, MediaCapture & HTTP 206 media.openStream", () => {
	test("BrowserPage normalizes dangerous URLs, hides native overlay under open modals, and PreviewWorld guards links & find caps in Chromium", async () => {
		expect(normalizeBrowserUrl("javascript:alert(1)")).toContain("https://duckduckgo.com/?q=");
		expect(normalizeBrowserUrl("file:///etc/passwd")).toContain("https://duckduckgo.com/?q=");
		expect(normalizeBrowserUrl("https://user:secret@example.com/path?a=1")).toBe(
			"https://example.com/path?a=1",
		);
		expect(normalizeBrowserUrl("127.0.0.1:8080/health")).toBe("http://127.0.0.1:8080/health");
		expect(
			rectsIntersect(
				{ left: 0, top: 0, width: 100, height: 100 },
				{ left: 99, top: 50, width: 10, height: 10 },
			),
		).toBe(true);
		expect(
			rectsIntersect(
				{ left: 0, top: 0, width: 100, height: 100 },
				{ left: 100, top: 0, width: 50, height: 50 },
			),
		).toBe(false);
		expect(PREVIEW_SELECTION_MAX_BYTES).toBe(262_144);

		const browserViewJs = await buildBrowserScript(
			join(REPO_ROOT, "apps/desktop/src/browser-view.ts"),
		);
		const previewWorldJs = await buildBrowserScript(
			join(REPO_ROOT, "apps/desktop/src/preview-world.ts"),
		);

		const browser = await chromium.launch({ channel: "chromium" });
		try {
			const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
			await page.route("https://hudson.local/**", (route) => {
				const path = new URL(route.request().url()).pathname;
				if (path === "/browser-view.js") {
					return route.fulfill({ body: browserViewJs, contentType: "application/javascript" });
				}
				if (path === "/preview-world.js") {
					return route.fulfill({ body: previewWorldJs, contentType: "application/javascript" });
				}
				return route.fulfill({
					body: "<!doctype html><html><body></body></html>",
					contentType: "text/html",
				});
			});
			await page.goto("https://hudson.local/overlay", { waitUntil: "domcontentloaded" });

			const overlayOutcome = await page.evaluate(async () => {
				const bvPath = "/browser-view.js";
				const bv = (await import(bvPath)) as {
					isBrowserFrameCovered: (el: HTMLElement, doc: Document) => boolean;
					createBrowserOverlayController: (driver: {
						show: (id: string) => Promise<void>;
						hide: (id: string) => Promise<void>;
						navigate: (id: string, url: string) => Promise<void>;
						step: (id: string, dir: "back" | "forward" | "reload") => Promise<void>;
						snapshot: (id: string) => Promise<string | null>;
					}) => {
						attach: (el: HTMLElement, doc: Document) => () => void;
						syncVisibility: () => Promise<boolean>;
						setTab: (id: string, zoom?: number) => Promise<void>;
						step: (dir: "back" | "forward" | "reload") => Promise<void>;
						currentState: () => {
							tabId: string;
							visible: boolean;
							covered: boolean;
							snapshotUrl: string | null;
						};
					};
				};

				const frame = document.createElement("div");
				Object.assign(frame.style, {
					position: "fixed",
					left: "100px",
					top: "80px",
					width: "800px",
					height: "600px",
				});
				document.body.appendChild(frame);

				const modal = document.createElement("dialog");
				modal.setAttribute("open", "");
				Object.assign(modal.style, {
					position: "fixed",
					left: "200px",
					top: "150px",
					width: "300px",
					height: "300px",
					margin: "0",
				});
				document.body.appendChild(modal);

				const ops: string[] = [];
				const controller = bv.createBrowserOverlayController({
					show: async (id) => {
						ops.push(`show:${id}`);
					},
					hide: async (id) => {
						ops.push(`hide:${id}`);
					},
					navigate: async (id, url) => {
						ops.push(`nav:${id}:${url}`);
					},
					step: async (id, dir) => {
						ops.push(`step:${id}:${dir}`);
					},
					snapshot: async (id) => `data:image/png;base64,ZmFrZQ==#${id}`,
				});

				const detach = controller.attach(frame, document);
				const coveredWhenOpen = bv.isBrowserFrameCovered(frame, document);
				const visWhenOpen = await controller.syncVisibility();
				modal.removeAttribute("open");
				const visWhenClosed = await controller.syncVisibility();
				modal.setAttribute("open", "");
				const visWhenReopened = await controller.syncVisibility();
				modal.removeAttribute("open");
				await controller.setTab("browser-2", 125);
				await controller.step("reload");
				const finalState = controller.currentState();
				detach();

				const pwPath = "/preview-world.js";
				const pw = (await import(pwPath)) as {
					createPreviewWorldController: () => {
						attachToDocument: (
							doc: Document,
							win: Window,
							opts: {
								onEvent: (ev: PreviewWorldEvent) => void;
							},
						) => () => void;
						findText: (doc: Document, query: string) => { count: number; paintedCount: number };
						clearFind: (doc: Document) => void;
					};
				};

				const main = document.createElement("main");
				for (let i = 0; i < 600; i += 1) {
					const p = document.createElement("p");
					p.textContent = `Section ${i}: needle value`;
					main.appendChild(p);
				}
				document.body.appendChild(main);

				const events: PreviewWorldEvent[] = [];
				const preview = pw.createPreviewWorldController();
				const detachPreview = preview.attachToDocument(document, window, {
					onEvent: (ev) => events.push(ev),
				});
				const findRes = preview.findText(document, "needle");

				const badLink = document.createElement("a");
				badLink.id = "bad-link";
				badLink.textContent = "Bad";
				badLink.setAttribute("href", "javascript:alert(1)");
				document.body.appendChild(badLink);

				const goodLink = document.createElement("a");
				goodLink.id = "good-link";
				goodLink.textContent = "Good";
				goodLink.setAttribute("href", "https://example.org/docs#top");
				document.body.appendChild(goodLink);

				Object.assign(globalThis, {
					__pwCleanup: () => {
						preview.clearFind(document);
						detachPreview();
					},
					__pwEvents: events,
				});

				return {
					coveredWhenOpen,
					visWhenOpen,
					visWhenClosed,
					visWhenReopened,
					ops,
					finalState,
					findRes,
				};
			});

			await page.locator("#bad-link").click();
			await page.locator("#good-link").click();
			const pwEvents = await page.evaluate(() => {
				const g = globalThis as {
					__pwEvents?: PreviewWorldEvent[];
					__pwCleanup?: () => void;
				};
				g.__pwCleanup?.();
				return g.__pwEvents ?? [];
			});

			expect(overlayOutcome.coveredWhenOpen).toBe(true);
			expect(overlayOutcome.visWhenOpen).toBe(false);
			expect(overlayOutcome.visWhenClosed).toBe(true);
			expect(overlayOutcome.visWhenReopened).toBe(false);
			expect(overlayOutcome.ops).toContain("show:browser-1");
			expect(overlayOutcome.ops).toContain("hide:browser-1");
			expect(overlayOutcome.ops).toContain("step:browser-2:reload");
			expect(overlayOutcome.finalState.tabId).toBe("browser-2");
			expect(overlayOutcome.finalState.snapshotUrl).toContain("browser-2");
			expect(overlayOutcome.findRes.count).toBe(600);
			expect(overlayOutcome.findRes.paintedCount).toBe(PREVIEW_FIND_HIGHLIGHT_CAP);
			expect(pwEvents.some((e) => e.kind === "link" && e.href.startsWith("javascript:"))).toBe(
				false,
			);
			expect(
				pwEvents.some((e) => e.kind === "link" && e.href === "https://example.org/docs#top"),
			).toBe(true);
		} finally {
			await browser.close();
		}
	});

	test("MediaCapture harvests workspace PNG/MP4 safely, refuses protected paths, and media.openStream serves HTTP 206 byte ranges over SSP", async () => {
		const root = makeTempDir("hh-media-e2e-");
		const workspace = join(root, "ws");
		const captureRoot = join(root, "home");
		mkdirSync(workspace, { recursive: true, mode: 0o700 });
		mkdirSync(captureRoot, { recursive: true, mode: 0o700 });

		const pngBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
			0x52,
		]);
		const mp4Bytes = new Uint8Array([
			0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
			0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0x61, 0x76, 0x63, 0x31, 0x6d, 0x70,
			0x34, 0x31,
		]);
		const imgFile = join(workspace, "render.png");
		const vidFile = join(workspace, "demo.mp4");
		writeFileSync(imgFile, pngBytes, { mode: 0o600 });
		writeFileSync(vidFile, mp4Bytes, { mode: 0o600 });

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* startDaemonRuntime({
						homePath: captureRoot,
						autoSpawnRunners: false,
						version: "0.1.0-test",
					});
					const call = openOwnerSocket({
						ownerSock: runtime.discovery.ownerSock,
						ownerToken: runtime.discovery.ownerToken ?? "",
					});
					const { threadId } = yield* Effect.promise(
						() =>
							call("thread.create", {
								title: "Media Stream Thread",
								inferenceProfileId: PROFILE,
							}) as Promise<{ threadId: string }>,
					);

					const captured = yield* Effect.gen(function* () {
						const media = yield* MediaCapture;
						const images = yield* media.captureMarkdownImages({
							threadId,
							captureRoot,
							workspaceDir: workspace,
							markdown: "![chart](render.png)",
						});
						const videos = yield* media.harvestShellVideos({
							threadId,
							captureRoot,
							workspaceDir: workspace,
							callStartMs: Date.now() - 5_000,
							commandText: "ffmpeg -y demo.mp4",
						});
						const blocked = yield* media.captureMarkdownImages({
							threadId,
							captureRoot,
							workspaceDir: workspace,
							markdown: "![secret](/etc/passwd)",
						});
						return { images, videos, blocked };
					}).pipe(Effect.provide(MediaCaptureLive));

					expect(captured.images).toHaveLength(1);
					expect(captured.videos).toHaveLength(1);
					expect(captured.blocked).toEqual([]);
					const videoCap = captured.videos[0];
					expect(videoCap?.captureId).toMatch(/^vid_/u);

					const firstSlice = yield* Effect.promise(
						() =>
							call("media.openStream", {
								threadId,
								captureId: videoCap?.captureId,
								offset: 0,
								length: 12,
							}) as Promise<{
								statusCode: number;
								contentRange: string;
								chunkBase64: string;
								eof: boolean;
								totalBytes: number;
							}>,
					);
					expect(firstSlice.statusCode).toBe(206);
					expect(firstSlice.contentRange).toBe(`bytes 0-11/${mp4Bytes.byteLength}`);
					expect(firstSlice.eof).toBe(false);

					const secondSlice = yield* Effect.promise(
						() =>
							call("media.openStream", {
								threadId,
								captureId: videoCap?.captureId,
								offset: 12,
								length: 64,
							}) as Promise<{
								statusCode: number;
								contentRange: string;
								chunkBase64: string;
								eof: boolean;
							}>,
					);
					expect(secondSlice.statusCode).toBe(206);
					expect(secondSlice.eof).toBe(true);
					const reassembled = Buffer.concat([
						Buffer.from(firstSlice.chunkBase64, "base64"),
						Buffer.from(secondSlice.chunkBase64, "base64"),
					]);
					expect(new Uint8Array(reassembled)).toEqual(mp4Bytes);

					yield* Effect.promise(async () => {
						await expect(
							call("media.openStream", {
								threadId,
								captureId: videoCap?.captureId,
								offset: mp4Bytes.byteLength + 10,
								length: 8,
							}),
						).rejects.toThrow();
					});
				}),
			),
		);
	});

	test("createDesktopMainCoordinator wires artifactProtocol, ipc-router, and isolated PreviewWorld preload delivery while blocking untrusted origins", async () => {
		const root = makeTempDir("hh-desktop-coord-");
		const docRoot = join(root, "doc");
		mkdirSync(docRoot, { recursive: true, mode: 0o700 });
		const docPath = join(docRoot, "brief.html");
		writeFileSync(docPath, "<!doctype html><html><body>Brief</body></html>", { mode: 0o600 });

		const attached: AttachedArtifactWorldPayload[] = [];
		const appOrigin = "http://127.0.0.1:43123";

		await Effect.runPromise(
			Effect.gen(function* () {
				const coordinator = yield* createDesktopMainCoordinator({
					os: "macos",
					target: "darwin-arm64",
					version: "0.1.0-test",
					channel: "stable",
					resourcesDir: root,
					senderPolicy: {
						appOrigin,
						requirePreloadBridge: true,
					},
					onAttachArtifact: (payload) => {
						attached.push(payload);
					},
				});

				const session = yield* coordinator.artifactProtocol.registerSession({
					sessionId: "sess-coord-1",
					hostId: "host_1",
					threadId: "thr_coord_1",
					documentPath: docPath,
					allowedRoot: docRoot,
					htmlBytes: new TextEncoder().encode("<html><body>Coordinator</body></html>"),
					interactive: true,
					allowImages: false,
				});

				const trustedFrame = {
					url: `${appOrigin}/today`,
					isMainFrame: true,
					fromPreloadBridge: true,
					windowId: "desktop-win-1",
				};

				yield* coordinator.invokeFromFrame(
					"hudson:preview:attach",
					{
						id: "preview-1",
						target: { url: session.entryUrl, stateUrl: session.stateUrl },
					},
					trustedFrame,
				);
				expect(attached).toHaveLength(1);
				expect(attached[0]?.targetUrl).toBe(session.entryUrl);
				expect(attached[0]?.stateUrl).toBe(`${session.origin}/__hudson_state__`);
				expect(attached[0]?.worldScript.length).toBeGreaterThan(0);
				expect(attached[0]?.worldScript).toContain(session.origin);

				const rogueExit = yield* Effect.exit(
					coordinator.invokeFromFrame(
						"hudson:preview:attach",
						{ id: "preview-rogue", target: session.entryUrl },
						{
							url: `${session.origin}/brief.html`,
							isMainFrame: true,
							fromPreloadBridge: true,
						},
					),
				);
				expect(Exit.isFailure(rogueExit)).toBe(true);

				yield* coordinator.invokeFromFrame(
					"hudson:preview:dispose",
					{ id: "preview-1" },
					trustedFrame,
				);
				yield* coordinator.dispose();
			}),
		);
	});
});
