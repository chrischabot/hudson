import { describe, expect, test } from "bun:test";
import { registerBodyLoader } from "@hudson/elements";
import * as Effect from "effect/Effect";
import { Window as HappyWindow } from "happy-dom";
import {
	createHudsonAppController,
	createThreadViewData,
	mountHudsonApp,
	registerElementsRoomBridge,
	runElementsEvent,
} from "../src/index.ts";

function buildMinimalPdfBytes(): Uint8Array {
	const header = "%PDF-1.4\n";
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>\nendobj\n",
		"4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n",
	];
	let offset = header.length;
	const offsets: number[] = [];
	let body = header;
	for (const obj of objects) {
		offsets.push(offset);
		body += obj;
		offset += obj.length;
	}
	const xrefPos = body.length;
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const pos of offsets) {
		body += `${String(pos).padStart(10, "0")} 00000 n \n`;
	}
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return new TextEncoder().encode(body);
}

async function withHappyDom<T>(fn: (win: Window, doc: Document) => Promise<T>): Promise<T> {
	const win = new HappyWindow({ url: "https://hudson.local/", width: 1280, height: 800 });
	const keys = [
		"window",
		"document",
		"navigator",
		"location",
		"HTMLElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLButtonElement",
		"HTMLCanvasElement",
		"HTMLIFrameElement",
		"Element",
		"Node",
		"Event",
		"CustomEvent",
		"MessageEvent",
		"KeyboardEvent",
		"MouseEvent",
		"MutationObserver",
		"DOMParser",
		"DOMMatrix",
		"Comment",
		"Text",
		"DocumentFragment",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
	] as const;
	const saved = new Map<string, unknown>();
	const globalRecord = globalThis as unknown as Record<string, unknown>;
	const winRecord = win as unknown as Record<string, unknown>;
	for (const key of keys) {
		saved.set(key, globalRecord[key]);
		if (key === "window") globalRecord[key] = win;
		else if (key === "requestAnimationFrame")
			globalRecord[key] = (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0);
		else if (key === "cancelAnimationFrame") globalRecord[key] = (id: number) => clearTimeout(id);
		else globalRecord[key] = winRecord[key];
	}
	try {
		return await fn(win as unknown as Window, win.document as unknown as Document);
	} finally {
		for (const [key, value] of saved) globalRecord[key] = value;
		win.close();
	}
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition.");
}

describe("G-26 mounted dock viewers, queue editing, MCP App and by-reference loaders", () => {
	test("mounts lazy TerminalViewer, PdfViewer, and McpAppViewer in the dock and routes actions cleanly", async () => {
		await withHappyDom(async (_win, doc) => {
			const mutations: Array<{ method: string; params: Record<string, unknown> }> = [];
			const unregisterBridge = registerElementsRoomBridge({
				hostId: "host_dock_1",
				threadId: "thr_dock_1",
				fetchRoom: async (path, init) => {
					if (path === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method: string;
							params: Record<string, unknown>;
						};
						mutations.push({ method: body.method, params: body.params });
						if (body.method === "terminal.open") {
							return Response.json({ result: { terminalId: "term_aabbcc11" } });
						}
						if (body.method === "apps.request") {
							return Response.json({
								result: { result: { content: [{ type: "text", text: "app-tool-ok" }] } },
							});
						}
						return Response.json({ result: {} });
					}
					if (path.startsWith("/room/terminal")) {
						const url = new URL(path, "http://127.0.0.1");
						const after = Number(url.searchParams.get("after") ?? 0);
						if (after === 0) {
							return Response.json({ seq: 1, chunks: ["HUDSON_DOCK_TERM_READY\r\n"] });
						}
						await new Promise((r) => setTimeout(r, 40));
						return Response.json({ seq: after, chunks: [] });
					}
					return Response.json({}, { status: 404 });
				},
			});

			try {
				const rootEl = doc.createElement("div");
				doc.body.appendChild(rootEl);
				const mounted = await Effect.runPromise(
					mountHudsonApp(rootEl, {
						initialHref: "/t/thr_dock_1",
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_dock_1",
							threads: {
								thr_dock_1: createThreadViewData({
									threadId: "thr_dock_1",
									hostId: "host_dock_1",
									title: "Dock journey",
									rows: [],
								}),
							},
						},
					}),
				);
				await Effect.runPromise(mounted.controller.hydrateClient());
				try {
					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_1", {
							_tag: "DockOpen",
							kind: "terminal",
							key: "shell-1",
							title: "Shell",
							text: "",
						}),
					);
					await waitFor(() => rootEl.querySelector('[data-slot="terminal-viewer"]') !== null);
					const termItem =
						mounted.controller.getState().workspace.threads.thr_dock_1?.dockItems?.[
							"terminal:shell-1"
						];
					const termCtrl =
						termItem?.kind === "viewer" && termItem.viewer.kind === "terminal"
							? termItem.viewer.controller
							: undefined;
					expect(termCtrl).toBeDefined();
					if (!termCtrl) throw new Error("Expected terminal dock controller to be mounted.");
					await waitFor(() =>
						termCtrl.getScrollback().join("\n").includes("HUDSON_DOCK_TERM_READY"),
					);
					termCtrl.sendInput("ls\n");
					expect(
						mutations.some((m) => m.method === "terminal.write" && m.params.data === "ls\n"),
					).toBe(true);

					const pdfBytes = buildMinimalPdfBytes();
					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_1", {
							_tag: "DockOpen",
							kind: "pdf",
							key: "spec.pdf",
							title: "spec.pdf",
							text: "",
							pdfBase64: Buffer.from(pdfBytes).toString("base64"),
						}),
					);
					await waitFor(() => rootEl.querySelector('[data-slot="pdf-viewer"]') !== null);
					await waitFor(() => {
						const item =
							mounted.controller.getState().workspace.threads.thr_dock_1?.dockItems?.[
								"pdf:spec.pdf"
							];
						return (
							item?.kind === "viewer" && item.viewer.kind === "pdf" && item.viewer.pageCount === 1
						);
					});

					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_1", {
							_tag: "DockOpen",
							kind: "mcp-app",
							key: "app_1",
							title: "Tracker",
							text: "",
							server: "tracker",
							appInstanceId: "app_1",
							resourceUri: "ui://tracker/main",
							sandboxOrigin: "https://apps.hudson.local",
						}),
					);
					const appItem =
						mounted.controller.getState().workspace.threads.thr_dock_1?.dockItems?.[
							"mcp-app:app_1"
						];
					const appCtrl =
						appItem?.kind === "viewer" && appItem.viewer.kind === "mcp-app"
							? appItem.viewer.controller
							: undefined;
					expect(appCtrl).toBeDefined();
					if (!appCtrl) throw new Error("Expected MCP App dock controller to be mounted.");
					const appReply = await appCtrl.handleIncomingMessage(
						{
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name: "refresh", arguments: { id: "42" } },
						},
						{ origin: "https://apps.hudson.local", source: null },
					);
					expect(appReply?.result).toEqual({ content: [{ type: "text", text: "app-tool-ok" }] });
					expect(mutations.some((m) => m.method === "apps.request")).toBe(true);

					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_1", {
							_tag: "DockClose",
							region: "bottom",
						}),
					);
					expect(mutations.some((m) => m.method === "terminal.close")).toBe(true);
					expect(termCtrl.getResourceStats().disposed).toBe(true);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			} finally {
				unregisterBridge();
			}
		});
	}, 15000);

	test("edits and withdraws queued composer messages and resolves by-reference spec/HTML bodies", async () => {
		await withHappyDom(async (_win, doc) => {
			const specHash = "a".repeat(64);
			const htmlHash = "b".repeat(64);
			const unregisterLoader = registerBodyLoader("host_ref_1", async (hash) => {
				if (hash === specHash) {
					return JSON.stringify({
						root: "t",
						elements: { t: { type: "Text", props: { text: "By-ref spec body rendered" } } },
					});
				}
				if (hash === htmlHash) return "<p>By-ref HTML body rendered</p>";
				throw new Error("Missing blob");
			});

			try {
				const ctrl = await Effect.runPromise(
					createHudsonAppController({
						initialHref: "/t/thr_q_1",
						ssrMode: false,
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_q_1",
							threads: {
								thr_q_1: createThreadViewData({
									threadId: "thr_q_1",
									hostId: "host_ref_1",
									title: "Queue & Refs",
									running: true,
									rows: [
										{
											kind: "response",
											key: "resp:ref",
											turn: null,
											entryId: 1,
											at: 1,
											streaming: false,
											model: "standard",
											final: true,
											blocks: [
												{
													kind: "ui-spec",
													key: "ui:ref",
													callId: "c1",
													title: "Offloaded view",
													summary: "Spec ref",
													specRef: { hash: specHash, bytes: 80 },
												},
												{
													kind: "html-render",
													key: "html:ref",
													callId: "c2",
													title: "Offloaded page",
													initialHeight: 200,
													htmlRef: { hash: htmlHash, bytes: 32 },
												},
											],
										},
									],
								}),
							},
						},
					}),
				);

				ctrl.updateWorkspace((prev) => {
					const thr = prev.threads.thr_q_1;
					if (!thr) throw new Error("Expected thread thr_q_1 to exist.");
					return {
						...prev,
						threads: {
							...prev.threads,
							thr_q_1: { ...thr, composerDraft: "Queued draft one" },
						},
					};
				});
				const first = await Effect.runPromise(ctrl.submitComposer("thr_q_1", "followUp"));
				expect(first).not.toBeNull();
				if (!first) throw new Error("Expected queued composer submission.");
				expect(ctrl.getState().workspace.threads.thr_q_1?.composerQueuedInputs.length).toBe(1);

				await Effect.runPromise(
					runElementsEvent(ctrl, "thr_q_1", {
						_tag: "ComposerQueueOp",
						requestId: first.requestId,
						op: "edit",
						nextText: "Queued draft edited",
					}),
				);
				expect(ctrl.getState().workspace.threads.thr_q_1?.composerQueuedInputs[0]?.text).toBe(
					"Queued draft edited",
				);

				await Effect.runPromise(
					runElementsEvent(ctrl, "thr_q_1", {
						_tag: "ComposerQueueOp",
						requestId: first.requestId,
						op: "withdraw",
					}),
				);
				expect(ctrl.getState().workspace.threads.thr_q_1?.composerQueuedInputs.length).toBe(0);
				const pending = await Effect.runPromise(ctrl.outbox.listPending());
				expect(pending.length).toBe(0);

				const rootEl = doc.createElement("div");
				doc.body.appendChild(rootEl);
				const mounted = await Effect.runPromise(
					mountHudsonApp(rootEl, { controller: ctrl, rootDocument: doc }),
				);
				await Effect.runPromise(ctrl.hydrateClient());
				try {
					await waitFor(() => (rootEl.textContent ?? "").includes("By-ref spec body rendered"));
					await waitFor(() => rootEl.querySelector('[data-slot="artifact-viewer"]') !== null);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			} finally {
				unregisterLoader();
			}
		});
	}, 15000);

	test("retries transient 503 terminal polls, decodes split UTF-8 chunksBase64, detaches on 404, closes superseded concurrent PTYs, and falls back on PDF load errors", async () => {
		await withHappyDom(async (_win, doc) => {
			const mutations: Array<{ method: string; params: Record<string, unknown> }> = [];
			const openResolvers: Array<(terminalId: string) => void> = [];
			let termPollCount = 0;
			const unregisterBridge = registerElementsRoomBridge({
				hostId: "host_dock_retry",
				threadId: "thr_dock_retry",
				fetchRoom: async (path, init) => {
					if (path === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method: string;
							params: Record<string, unknown>;
						};
						mutations.push({ method: body.method, params: body.params });
						if (body.method === "terminal.open") {
							const terminalId = await new Promise<string>((resolve) => {
								openResolvers.push(resolve);
							});
							return Response.json({ result: { terminalId } });
						}
						return Response.json({ result: {} });
					}
					if (path.startsWith("/room/terminal")) {
						const url = new URL(path, "http://127.0.0.1");
						const id = url.searchParams.get("id");
						if (id !== "term_aabb0002") {
							return Response.json({}, { status: 404 });
						}
						termPollCount += 1;
						if (termPollCount === 1) {
							return Response.json({ error: "busy" }, { status: 503 });
						}
						if (termPollCount === 2) {
							return Response.json({
								seq: 1,
								chunksBase64: [Buffer.from([0xf0, 0x9f]).toString("base64")],
							});
						}
						if (termPollCount === 3) {
							return Response.json({
								seq: 2,
								chunksBase64: [
									Buffer.from([0x98, 0x80, 0x20, 0x4f, 0x4b, 0x0d, 0x0a]).toString("base64"),
								],
							});
						}
						return Response.json({ error: "gone" }, { status: 404 });
					}
					return Response.json({}, { status: 404 });
				},
			});
			const unregisterPdfLoader = registerBodyLoader("host_dock_retry", async () => {
				throw new Error("PDF blob unreachable");
			});

			try {
				const rootEl = doc.createElement("div");
				doc.body.appendChild(rootEl);
				const mounted = await Effect.runPromise(
					mountHudsonApp(rootEl, {
						initialHref: "/t/thr_dock_retry",
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_dock_retry",
							threads: {
								thr_dock_retry: createThreadViewData({
									threadId: "thr_dock_retry",
									hostId: "host_dock_retry",
									title: "Dock resilience",
									rows: [],
								}),
							},
						},
					}),
				);
				await Effect.runPromise(mounted.controller.hydrateClient());
				try {
					const firstOpen = Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_retry", {
							_tag: "DockOpen",
							kind: "terminal",
							key: "race",
							title: "Shell",
							text: "",
						}),
					);
					await waitFor(() => openResolvers.length === 1);
					const secondOpen = Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_retry", {
							_tag: "DockOpen",
							kind: "terminal",
							key: "race",
							title: "Shell",
							text: "",
						}),
					);
					await waitFor(() => openResolvers.length === 2);
					const [firstResolver, secondResolver] = openResolvers;
					if (!firstResolver || !secondResolver) {
						throw new Error("Expected two pending terminal.open resolvers.");
					}
					secondResolver("term_aabb0002");
					firstResolver("term_aabb0001");
					await Promise.all([firstOpen, secondOpen]);

					await waitFor(() =>
						mutations.some(
							(m) => m.method === "terminal.close" && m.params.terminalId === "term_aabb0001",
						),
					);
					const termItem =
						mounted.controller.getState().workspace.threads.thr_dock_retry?.dockItems?.[
							"terminal:race"
						];
					const termCtrl =
						termItem?.kind === "viewer" && termItem.viewer.kind === "terminal"
							? termItem.viewer.controller
							: undefined;
					expect(termCtrl).toBeDefined();
					if (!termCtrl) throw new Error("Expected terminal dock controller to be mounted.");
					expect(termCtrl.ptyId).toBe("term_aabb0002");

					await waitFor(() => {
						const text = termCtrl.getScrollback().join("\n");
						return text.includes("😀 OK") && text.includes("Terminal disconnected (HTTP 404)");
					});
					const scrollback = termCtrl.getScrollback().join("\n");
					expect(scrollback).not.toContain("\uFFFD");

					const writesBefore = mutations.filter((m) => m.method === "terminal.write").length;
					termCtrl.sendInput("after-disconnect\n");
					await new Promise((r) => setTimeout(r, 30));
					expect(mutations.filter((m) => m.method === "terminal.write").length).toBe(writesBefore);

					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_retry", {
							_tag: "DockOpen",
							kind: "pdf",
							key: "broken.pdf",
							title: "broken.pdf",
							text: "",
							blobHash: "c".repeat(64),
						}),
					);
					await waitFor(() =>
						(rootEl.querySelector('[data-slot="dock-log"]')?.textContent ?? "").includes(
							"PDF blob unreachable",
						),
					);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			} finally {
				unregisterPdfLoader();
				unregisterBridge();
			}
		});
	}, 15000);

	test("Plan 037: terminal dock streams split UTF-8 SSE chunks and handles event: closed cleanly", async () => {
		await withHappyDom(async (_win, doc) => {
			const mutations: Array<{ method: string; params: Record<string, unknown> }> = [];
			const terminalRequests: Array<{ url: string; accept: string | null }> = [];
			const unregisterBridge = registerElementsRoomBridge({
				hostId: "host_dock_sse",
				threadId: "thr_dock_sse",
				fetchRoom: async (path, init) => {
					if (path === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method: string;
							params: Record<string, unknown>;
						};
						mutations.push({ method: body.method, params: body.params });
						if (body.method === "terminal.open") {
							return Response.json({ result: { terminalId: "term_sse00001" } });
						}
						return Response.json({ result: {} });
					}
					if (path.startsWith("/room/terminal")) {
						const accept = new Headers(init?.headers).get("accept");
						terminalRequests.push({ url: path, accept });
						const encoder = new TextEncoder();
						const stream = new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(": keepalive\n\n"));
								controller.enqueue(
									encoder.encode(
										`event: chunk\ndata: ${JSON.stringify({
											seq: 1,
											chunksBase64: [Buffer.from([0xf0, 0x9f]).toString("base64")],
										})}\n\n`,
									),
								);
								controller.enqueue(
									encoder.encode(
										`event: chunk\ndata: ${JSON.stringify({
											seq: 2,
											chunksBase64: [
												Buffer.from([0x9a, 0x80, 0x20, 0x53, 0x53, 0x45, 0x0d, 0x0a]).toString(
													"base64",
												),
											],
										})}\n\n`,
									),
								);
								controller.enqueue(encoder.encode("event: closed\ndata: {}\n\n"));
								controller.close();
							},
						});
						return new Response(stream, {
							status: 200,
							headers: { "Content-Type": "text/event-stream; charset=utf-8" },
						});
					}
					return Response.json({}, { status: 404 });
				},
			});

			try {
				const rootEl = doc.createElement("div");
				doc.body.appendChild(rootEl);
				const mounted = await Effect.runPromise(
					mountHudsonApp(rootEl, {
						initialHref: "/t/thr_dock_sse",
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_dock_sse",
							threads: {
								thr_dock_sse: createThreadViewData({
									threadId: "thr_dock_sse",
									hostId: "host_dock_sse",
									title: "Dock SSE",
									rows: [],
								}),
							},
						},
					}),
				);
				await Effect.runPromise(mounted.controller.hydrateClient());
				try {
					await Effect.runPromise(
						runElementsEvent(mounted.controller, "thr_dock_sse", {
							_tag: "DockOpen",
							kind: "terminal",
							key: "sse-1",
							title: "Shell SSE",
							text: "",
						}),
					);
					const termItem =
						mounted.controller.getState().workspace.threads.thr_dock_sse?.dockItems?.[
							"terminal:sse-1"
						];
					const termCtrl =
						termItem?.kind === "viewer" && termItem.viewer.kind === "terminal"
							? termItem.viewer.controller
							: undefined;
					if (!termCtrl) throw new Error("Expected terminal controller");

					await waitFor(() => {
						const text = termCtrl.getScrollback().join("\n");
						return text.includes("🚀 SSE") && text.includes("[Terminal closed.]");
					});
					const scrollback = termCtrl.getScrollback().join("\n");
					expect(scrollback).not.toContain("\uFFFD");
					expect(terminalRequests.length).toBe(1);
					expect(terminalRequests[0]?.accept ?? "").toContain("text/event-stream");

					const writesBefore = mutations.filter((m) => m.method === "terminal.write").length;
					termCtrl.sendInput("after-sse-closed\n");
					await new Promise((r) => setTimeout(r, 30));
					expect(mutations.filter((m) => m.method === "terminal.write").length).toBe(writesBefore);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			} finally {
				unregisterBridge();
			}
		});
	}, 15000);
});
