import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { FrameDecoder } from "@hudson/protocol/frame";
import { sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { chromium } from "playwright";
import { executive } from "../executive/driver/executive.ts";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { installFront, opsThreadId, projectId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

async function startTestDaemon(clean: AsyncDisposableStack, prefix: string) {
	const home = await mkdtemp(join(tmpdir(), prefix));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	await chmod(home, 0o700);
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	return Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Scope.provide(scope)),
	);
}

test("GAP-009: GET /room/file rejects >10 MiB files in workspace/ with 400 and allows <=10 MiB boundary", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean, "hh-gap009-");
	const callOwner = openOwnerSocket({
		ownerSock: runtime.layout.ownerSock,
		ownerToken: runtime.discovery.ownerToken ?? "",
	});
	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	await callOwner("thread.create", {
		threadId,
		title: "GAP-009 Size Limit",
	});
	const { thread } = (await callOwner("thread.get", { threadId })) as {
		thread: { directory_path: string };
	};
	const workspaceDir = join(thread.directory_path, "workspace");
	await mkdir(workspaceDir, { recursive: true });

	const limitBytes = 10 * 1024 * 1024;
	await writeFile(join(workspaceDir, "oversized.txt"), "");
	await truncate(join(workspaceDir, "oversized.txt"), limitBytes + 1);
	await writeFile(join(workspaceDir, "exact-10mib.txt"), Buffer.alloc(limitBytes, 0x61));

	const assetsDir = await mkdtemp(join(tmpdir(), "hh-gap009-web-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		home: runtime.layout.home,
		threadId,
		assets: await buildWebApp(assetsDir),
	});
	clean.defer(() => room.close());

	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };

	const oversizedResp = await fetch(`${origin}/room/file?path=oversized.txt`, {
		headers: { authorization: `Bearer ${session}` },
	});
	expect(oversizedResp.status).toBe(400);
	expect(await oversizedResp.json()).toEqual({ error: "File cannot be opened." });

	const exactResp = await fetch(`${origin}/room/file?path=exact-10mib.txt`, {
		headers: { authorization: `Bearer ${session}` },
	});
	expect(exactResp.status).toBe(200);
	const exactBody = (await exactResp.json()) as { path: string; size: number };
	expect(exactBody.path).toBe("exact-10mib.txt");
	expect(exactBody.size).toBe(limitBytes);
}, 60_000);

test("GAP-030: Chromium G-1 POST /room/mutate replays thread.fork once across owner-room restart", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Seed reply for Chromium G-1.");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	await host.call("thread.create", {
		threadId,
		title: "Chromium G-1 Root",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "seed message" });
	const entries = await until(async () => {
		const res = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Array<{ id: number; kind: string }> };
		return res.entries.filter((e) => e.kind === "assistant").length >= 1 ? res.entries : undefined;
	}, 20_000);
	const assistantEntry = entries.find((e) => e.kind === "assistant");
	if (!assistantEntry) throw new Error("Expected assistant entry");

	const assetsDir = await mkdtemp(join(tmpdir(), "hh-gap030-web-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const assets = await buildWebApp(assetsDir);

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();

	let currentSession = "";
	page.on("response", async (res) => {
		if (res.ok() && new URL(res.url()).pathname === "/room/open") {
			const payload = (await res.json().catch(() => null)) as { session?: string } | null;
			if (typeof payload?.session === "string") {
				currentSession = payload.session;
			}
		}
	});

	let activeRoom = await serveOwnerRoom({ home: host.home, threadId, assets });
	let roomClosed = false;
	clean.defer(() => {
		if (!roomClosed) activeRoom.close();
	});

	await page.goto(activeRoom.url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });
	await until(async () => (currentSession ? true : undefined), 10_000);

	const forkReqId = Effect.runSync(mintUuidv7);
	const firstMutate = await page.evaluate(
		async ({ token, reqId, tid, entryId }) => {
			const res = await fetch("/room/mutate", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					requestId: reqId,
					method: "thread.fork",
					params: {
						threadId: tid,
						atEntryId: entryId,
						title: "Chromium Fork",
						workspace: "shared",
					},
				}),
			});
			return { status: res.status, body: await res.json() };
		},
		{ token: currentSession, reqId: forkReqId, tid: threadId, entryId: assistantEntry.id },
	);
	expect(firstMutate.status).toBe(200);
	const forkedThreadId = (firstMutate.body as { result: { thread: string } }).result.thread;
	expect(forkedThreadId).toStartWith("thr_");

	activeRoom.close();
	roomClosed = true;
	currentSession = "";

	activeRoom = await serveOwnerRoom({ home: host.home, threadId, assets });
	roomClosed = false;

	await page.goto("about:blank");
	await page.goto(activeRoom.url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });
	await until(async () => (currentSession ? true : undefined), 10_000);

	const replayedMutate = await page.evaluate(
		async ({ token, reqId, tid, entryId }) => {
			const res = await fetch("/room/mutate", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					requestId: reqId,
					method: "thread.fork",
					params: {
						workspace: "shared",
						title: "Chromium Fork",
						atEntryId: entryId,
						threadId: tid,
					},
				}),
			});
			return { status: res.status, body: await res.json() };
		},
		{ token: currentSession, reqId: forkReqId, tid: threadId, entryId: assistantEntry.id },
	);
	expect(replayedMutate.status).toBe(200);
	expect(replayedMutate.body).toEqual(firstMutate.body);

	const listed = (await host.call("thread.list")) as { threads: { thread_id: string }[] };
	expect(listed.threads).toHaveLength(2);

	const conflictMutate = await page.evaluate(
		async ({ token, reqId, tid, entryId }) => {
			const res = await fetch("/room/mutate", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					requestId: reqId,
					method: "thread.fork",
					params: {
						threadId: tid,
						atEntryId: entryId,
						title: "Conflicting Fork",
						workspace: "shared",
					},
				}),
			});
			return { status: res.status, body: await res.json() };
		},
		{ token: currentSession, reqId: forkReqId, tid: threadId, entryId: assistantEntry.id },
	);
	expect(conflictMutate.status).toBe(409);
	expect(conflictMutate.body).toMatchObject({ code: "idempotency_conflict" });
}, 90_000);

test("GAP-030: Chromium inline memory Edit and Forget flow executes without native prompt or confirm dialogs", async () => {
	await using clean = new AsyncDisposableStack();
	const { home, op, submit, save } = await executive(clean, {
		settings: { memoryMirrors: ["MEMORY.md"] },
	});
	const text = "Original shipment cutoff is Thursday.";
	const hit = await submit(opsThreadId, text, { historyAudience: ["*"] });
	expect(await save("gap030-memory", text, [hit.span])).toMatchObject({ status: "applied" });

	const room = await chromeRoom(clean, home, await installFront(home));
	await room.page.goto(new URL(`/p/${projectId}`, room.page.url()).href, {
		waitUntil: "domcontentloaded",
	});
	await room.page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });

	let dialogCount = 0;
	room.page.on("dialog", (dialog) => {
		dialogCount += 1;
		void dialog.dismiss();
	});

	await room.page.locator('[data-slot="thread-menu-trigger"]').click();
	await room.page.locator('[data-room-action="open-memories"]').click();

	const entry = room.page.locator('[data-memory-id="gap030-memory"]');
	await entry.getByText(text, { exact: true }).waitFor({ timeout: 15_000 });

	await entry.getByRole("button", { name: "Correct memory" }).click();
	const editInput = entry.getByRole("textbox", { name: "Correct memory" });
	await editInput.waitFor({ timeout: 15_000 });
	await editInput.fill("Corrected shipment cutoff is Tuesday.");
	await entry.getByRole("button", { name: "Save" }).click();
	await entry.getByText("Corrected shipment cutoff is Tuesday.", { exact: true }).waitFor({
		timeout: 15_000,
	});
	expect(await op("memory_read", { entryId: "gap030-memory" })).toMatchObject({
		result: { hits: [{ revision: 2, text: "Corrected shipment cutoff is Tuesday." }] },
	});

	await entry.getByRole("button", { name: "Forget permanently" }).click();
	await entry.getByRole("button", { name: "Confirm forget" }).click();
	await entry.waitFor({ state: "detached", timeout: 15_000 });
	expect(await op("memory_read", { entryId: "gap030-memory" })).toMatchObject({
		status: "applied",
		result: { hits: [] },
	});
	expect(dialogCount).toBe(0);
}, 60_000);

test("GAP-031: Chromium rapid async popstate followed immediately by navigation does not snap back while real browser Back works", async () => {
	await using clean = new AsyncDisposableStack();
	const assetsDir = await mkdtemp(join(tmpdir(), "hh-gap031-web-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const build = await buildWebApp(assetsDir);

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext({ serviceWorkers: "block" });
	const page = await context.newPage();

	await page.route("https://workspace.test/**", async (route) => {
		const path = new URL(route.request().url()).pathname;
		const file = Bun.file(path.includes(".") ? join(assetsDir, path) : build.indexHtmlPath);
		if (!(await file.exists())) return route.fulfill({ status: 404, body: "" });
		return route.fulfill({
			contentType: file.type,
			body: Buffer.from(await file.arrayBuffer()),
		});
	});

	await page.goto("https://workspace.test/today", { waitUntil: "domcontentloaded" });
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 15_000 });

	await page.getByRole("button", { name: "Projects", exact: true }).click();
	await page.getByRole("heading", { name: "Projects", exact: true }).waitFor({ timeout: 15_000 });

	await page.getByRole("button", { name: "Inbox", exact: true }).click();
	await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor({ timeout: 15_000 });

	await page.getByRole("button", { name: "Chats", exact: true }).click();
	await page.getByRole("button", { name: "Archived threads", exact: true }).click();
	await page
		.getByRole("heading", { name: "Archived threads", exact: true })
		.waitFor({ timeout: 15_000 });
	expect(new URL(page.url()).pathname).toBe("/archive");

	await page.evaluate(() => {
		window.history.back();
	});
	await page.getByRole("button", { name: "Hosts", exact: true }).click();
	await page.getByRole("heading", { name: "Hosts", exact: true }).waitFor({ timeout: 15_000 });

	await Bun.sleep(250);
	expect(new URL(page.url()).pathname).toBe("/hosts");
	expect(await page.getByRole("heading", { name: "Hosts", exact: true }).isVisible()).toBe(true);

	await page.goBack();
	await page.waitForFunction(() => window.location.pathname !== "/hosts", null, {
		timeout: 15_000,
	});
	const pathAfterBack = new URL(page.url()).pathname;
	expect(["/archive", "/chats"]).toContain(pathAfterBack);
	const expectedHeading = pathAfterBack === "/archive" ? "Archived threads" : "Chats";
	await page.getByRole("heading", { name: expectedHeading, exact: true }).waitFor({
		timeout: 15_000,
	});
}, 45_000);

test("GAP-037: HudsonThreadGeometry executes 0 forced reflows in Chromium and /room/terminal SSE AbortSignal sends SSP unsub", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title"))
			return JSON.stringify({ title: "Geometry" });
		return "Geometry measurement reply with steady height.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	await host.call("thread.create", {
		threadId,
		title: "GAP-037 Geometry",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "turn one" });
	await host.call("thread.submit", { threadId, text: "turn two" });
	await until(async () => {
		const res = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Array<{ kind: string }> };
		return res.entries.filter((e) => e.kind === "assistant").length >= 2 ? res.entries : undefined;
	}, 20_000);

	const assetsDir = await mkdtemp(join(tmpdir(), "hh-gap037-web-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const assets = await buildWebApp(assetsDir);

	const geomRoom = await serveOwnerRoom({ home: host.home, threadId, assets });
	clean.defer(() => geomRoom.close());

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext();
	await context.addInitScript(() => {
		const globalState = window as unknown as {
			__hudsonReflowProbe?: {
				forcedReflows: number;
				reads: number;
				writes: number;
				details: string[];
			};
		};
		const probe = { forcedReflows: 0, reads: 0, writes: 0, details: [] as string[] };
		globalState.__hudsonReflowProbe = probe;
		let dirtyLayout = false;
		let resetScheduled = false;
		const markWrite = () => {
			probe.writes += 1;
			dirtyLayout = true;
			if (!resetScheduled) {
				resetScheduled = true;
				queueMicrotask(() => {
					dirtyLayout = false;
					resetScheduled = false;
				});
			}
		};
		const inViewport = (el: unknown) => {
			if (!(el instanceof Element)) return false;
			return Boolean(
				el.closest('[data-slot="message-scroller-viewport"]') ||
					el.getAttribute("data-slot") === "message-scroller-viewport",
			);
		};
		const markRead = (el: unknown, op: string) => {
			if (!inViewport(el)) return;
			probe.reads += 1;
			if (dirtyLayout) {
				probe.forcedReflows += 1;
				probe.details.push(op);
			}
		};

		const origRect = Element.prototype.getBoundingClientRect;
		Element.prototype.getBoundingClientRect = function (this: Element) {
			markRead(this, "getBoundingClientRect");
			return origRect.call(this);
		};

		for (const prop of ["clientHeight", "clientWidth", "scrollTop"] as const) {
			const desc = Object.getOwnPropertyDescriptor(Element.prototype, prop);
			if (desc?.get) {
				const origGet = desc.get;
				const origSet = desc.set;
				Object.defineProperty(Element.prototype, prop, {
					configurable: true,
					get(this: Element) {
						if (prop !== "scrollTop") markRead(this, prop);
						return origGet.call(this);
					},
					...(origSet
						? {
								set(this: Element, val: number) {
									return origSet.call(this, val);
								},
							}
						: {}),
				});
			}
		}

		const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
		CSSStyleDeclaration.prototype.setProperty = function (
			this: CSSStyleDeclaration,
			property: string,
			value: string | null,
			priority?: string,
		) {
			if (property === "--transcript-height") markWrite();
			return origSetProperty.call(this, property, value, priority);
		};

		const translateDesc = Object.getOwnPropertyDescriptor(
			CSSStyleDeclaration.prototype,
			"translate",
		);
		if (translateDesc?.set && translateDesc.get) {
			const origSet = translateDesc.set;
			const origGet = translateDesc.get;
			Object.defineProperty(CSSStyleDeclaration.prototype, "translate", {
				configurable: true,
				get(this: CSSStyleDeclaration) {
					return origGet.call(this);
				},
				set(this: CSSStyleDeclaration, val: string) {
					markWrite();
					return origSet.call(this, val);
				},
			});
		}
	});

	const page = await context.newPage();
	await page.goto(geomRoom.url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-slot="message-scroller-viewport"][data-measured-transcript]').waitFor({
		timeout: 15_000,
	});
	await page.locator("[data-positioned-row]").first().waitFor({ timeout: 15_000 });
	await page.setViewportSize({ width: 920, height: 640 });
	await Bun.sleep(100);
	await page.setViewportSize({ width: 1280, height: 800 });
	await Bun.sleep(100);

	const probeResult = await page.evaluate(() => {
		const globalState = window as unknown as {
			__hudsonReflowProbe?: {
				forcedReflows: number;
				reads: number;
				writes: number;
				details: string[];
			};
		};
		return (
			globalState.__hudsonReflowProbe ?? { forcedReflows: -1, reads: 0, writes: 0, details: [] }
		);
	});
	expect(probeResult.reads).toBeGreaterThan(0);
	expect(probeResult.writes).toBeGreaterThan(0);
	expect(probeResult.forcedReflows).toBe(0);
	expect(probeResult.details).toEqual([]);

	const daemon = await startTestDaemon(clean, "hh-gap037-sse-");
	const callSseOwner = openOwnerSocket({
		ownerSock: daemon.layout.ownerSock,
		ownerToken: daemon.discovery.ownerToken ?? "",
	});
	const sseThreadId = Effect.runSync(mintPrefixedId("thr_"));
	await callSseOwner("thread.create", { threadId: sseThreadId, title: "GAP-037 SSE Abort" });

	const proxyHome = await mkdtemp(join(tmpdir(), "hh-gap037-proxy-"));
	clean.defer(() => rm(proxyHome, { recursive: true, force: true }));
	await chmod(proxyHome, 0o700);
	const proxySock = join(proxyHome, "owner-proxy.sock");
	const observedSubs: Array<{ readonly sid: number; readonly channel: string }> = [];
	const observedUnsubs: number[] = [];
	const activeProxySockets = new Set<Socket>();

	const proxyServer = createServer((clientSock) => {
		activeProxySockets.add(clientSock);
		const upstreamSock = createConnection(daemon.layout.ownerSock);
		activeProxySockets.add(upstreamSock);
		const c2dDecoder = new FrameDecoder(sspSessionDefaults.limits.message);

		clientSock.on("data", (chunk) => {
			upstreamSock.write(chunk);
			try {
				c2dDecoder.push(Uint8Array.from(chunk), (raw) => {
					const { header } = decodeEnvelope(raw);
					if (header.t === "sub" && typeof header.channel === "string") {
						observedSubs.push({ sid: Number(header.sid), channel: header.channel });
					} else if (header.t === "unsub") {
						observedUnsubs.push(Number(header.sid));
					}
				});
			} catch {}
		});
		upstreamSock.on("data", (chunk) => {
			if (!clientSock.destroyed) clientSock.write(chunk);
		});
		const cleanupPair = () => {
			activeProxySockets.delete(clientSock);
			activeProxySockets.delete(upstreamSock);
			clientSock.destroy();
			upstreamSock.destroy();
		};
		clientSock.once("close", cleanupPair);
		clientSock.once("error", cleanupPair);
		upstreamSock.once("close", cleanupPair);
		upstreamSock.once("error", cleanupPair);
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		proxyServer.once("error", rejectListen);
		proxyServer.listen(proxySock, () => resolveListen());
	});
	await chmod(proxySock, 0o600);
	clean.defer(async () => {
		for (const sock of activeProxySockets) sock.destroy();
		await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
	});

	const realDaemonJson = JSON.parse(
		await readFile(join(daemon.layout.home, "daemon.json"), "utf8"),
	) as {
		ownerSock: string;
		ownerToken: string;
		hostId: string;
	};
	await writeFile(
		join(proxyHome, "daemon.json"),
		JSON.stringify({ ...realDaemonJson, ownerSock: proxySock }),
		{ mode: 0o600 },
	);

	const sseRoom = await serveOwnerRoom({ home: proxyHome, threadId: sseThreadId, assets });
	clean.defer(() => sseRoom.close());
	const sseParsed = new URL(sseRoom.url);
	const sseOrigin = sseParsed.origin;
	const sseNonce = new URLSearchParams(sseParsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${sseOrigin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${sseNonce}`, origin: sseOrigin },
	});
	expect(opened.status).toBe(200);
	const { session: sseSession } = (await opened.json()) as { session: string };

	const fetchSseRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${sseSession}`);
		if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
			reqHeaders.set("origin", sseOrigin);
		}
		return fetch(`${sseOrigin}${path}`, { ...init, headers: reqHeaders });
	};

	const openTermRes = await fetchSseRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.open",
			params: { threadId: sseThreadId, cols: 80, rows: 24 },
		}),
	});
	expect(openTermRes.status).toBe(200);
	const terminalId = ((await openTermRes.json()) as { result: { terminalId: string } }).result
		.terminalId;

	const abortCtrl = new AbortController();
	const sseStreamRes = await fetchSseRoom(`/room/terminal?id=${terminalId}&after=0`, {
		headers: { accept: "text/event-stream" },
		signal: abortCtrl.signal,
	});
	expect(sseStreamRes.status).toBe(200);

	const termSub = await until(
		async () => observedSubs.find((s) => s.channel === `terminal:${terminalId}`),
		10_000,
	);
	expect(termSub.channel).toBe(`terminal:${terminalId}`);

	const writeRes = await fetchSseRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.write",
			params: { terminalId, data: "printf 'SSE_UNSUB_READY\\n'\n" },
		}),
	});
	expect(writeRes.status).toBe(200);

	const reader = sseStreamRes.body?.getReader();
	if (reader) {
		const textDecoder = new TextDecoder();
		let sawChunk = "";
		const readDeadline = Date.now() + 5_000;
		while (!sawChunk.includes("SSE_UNSUB_READY") && Date.now() < readDeadline) {
			const next = await reader.read();
			if (next.done) break;
			sawChunk += textDecoder.decode(next.value, { stream: true });
		}
	}

	abortCtrl.abort();
	await sseStreamRes.body?.cancel().catch(() => undefined);

	const matchedUnsub = await until(
		async () => (observedUnsubs.includes(termSub.sid) ? termSub.sid : undefined),
		10_000,
	);
	expect(matchedUnsub).toBe(termSub.sid);

	const infoAfterUnsub = await callSseOwner("terminal.info", { terminalId });
	expect(infoAfterUnsub.threadId).toBe(sseThreadId);

	await fetchSseRoom("/room/mutate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: Effect.runSync(mintUuidv7),
			method: "terminal.close",
			params: { terminalId },
		}),
	});
}, 90_000);
