import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createDurableOutbox,
	createVolatileClientPersistence,
	makeSspSession,
} from "@hudson/client";
import { appsSandboxWorker } from "@hudson/control/apps-sandbox";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { chromium } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId } from "../driver/mission.ts";

async function openRoomClient(clean: AsyncDisposableStack, home: string, threadId: string) {
	const assetsDir = await mkdtemp(join(tmpdir(), "hudson-g26-room-"));
	clean.defer(() => rm(assetsDir, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		home,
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
	const fetchRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST") reqHeaders.set("origin", origin);
		return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
	};
	return { room, origin, fetchRoom };
}

test("G-26: MCP App round trip flows through host apps.request and runner thread.viewAction", async () => {
	await using clean = new AsyncDisposableStack();
	const { home, model } = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			if (input.includes("Refresh shipping status from app")) {
				return "Shipping status refreshed with app context.";
			}
			return "NO_REPLY";
		},
	});
	const threadId = await installFront(home);
	await home.call("thread.submit", { thread: threadId, text: "Wake thread" });
	await until(async () => (model.requests.length > 0 ? true : undefined));

	const contextReqId = "01955555-5555-7555-8555-555555555501";
	const contextReply = (await home.call(
		"apps.request",
		{
			threadId,
			appInstanceId: "app_shipping_1",
			method: "ui/update-model-context",
			params: { text: "Selected carrier: Harbor Express; tracking #HE-9001" },
		},
		contextReqId,
	)) as { result: { ok: boolean; appInstanceId: string } };
	expect(contextReply.result.ok).toBe(true);
	expect(contextReply.result.appInstanceId).toBe("app_shipping_1");

	const replayReply = (await home.call(
		"apps.request",
		{
			threadId,
			appInstanceId: "app_shipping_1",
			method: "ui/update-model-context",
			params: { text: "Selected carrier: Harbor Express; tracking #HE-9001" },
		},
		contextReqId,
	)) as { result: { ok: boolean; appInstanceId: string } };
	expect(replayReply.result.ok).toBe(true);

	let conflicted = false;
	try {
		await home.call(
			"apps.request",
			{
				threadId,
				appInstanceId: "app_shipping_1",
				method: "ui/update-model-context",
				params: { text: "Different payload with reused requestId" },
			},
			contextReqId,
		);
	} catch {
		conflicted = true;
	}
	expect(conflicted).toBe(true);

	const { fetchRoom } = await openRoomClient(clean, home.home, threadId);
	const roomMutateRes = await fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			requestId: "01955555-5555-7555-8555-555555555502",
			method: "apps.request",
			params: {
				threadId,
				appInstanceId: "app_shipping_1",
				method: "ui/message",
				params: { text: "Refresh shipping status from app" },
			},
		}),
	});
	expect(roomMutateRes.status).toBe(200);
	const roomMutateBody = (await roomMutateRes.json()) as {
		result: { result: { accepted: boolean; appInstanceId: string } };
	};
	expect(roomMutateBody.result.result.accepted).toBe(true);
	expect(roomMutateBody.result.result.appInstanceId).toBe("app_shipping_1");

	const turnRequest = await until(async () =>
		model.requests.find((req) => req.includes("Refresh shipping status from app")),
	);
	expect(turnRequest).toContain("Selected carrier: Harbor Express; tracking #HE-9001");
}, 60000);

test("G-26: terminal.* SSP runs a real PTY and streams output over SSP and /room/terminal", async () => {
	await using clean = new AsyncDisposableStack();
	const { home } = await executive(clean, { scope: projectId });
	const threadId = await installFront(home);

	const opened = (await home.call("terminal.open", {
		threadId,
		cols: 80,
		rows: 24,
	})) as { terminalId: string };
	expect(opened.terminalId).toMatch(/^term_/u);

	const discovery = JSON.parse(await Bun.file(join(home.home, "daemon.json")).text()) as {
		ownerSock: string;
		ownerToken: string;
		hostId: string;
	};
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const ssp = await Effect.runPromise(
		makeSspSession({
			hostId: discovery.hostId,
			candidates: Effect.succeed([
				{ carrier: "unix", address: home.home, hostId: discovery.hostId },
			]),
			dial: dialUnixSsp(() =>
				Effect.succeed({ path: discovery.ownerSock, token: discovery.ownerToken }),
			),
		}).pipe(Scope.provide(scope)),
	);

	const receivedChunks: string[] = [];
	const subFiber = Effect.runFork(
		ssp.subscribe(`terminal:${opened.terminalId}`).pipe(
			Stream.runForEach((frame) =>
				Effect.sync(() => {
					const raw = frame.body;
					if (raw instanceof Uint8Array) receivedChunks.push(new TextDecoder().decode(raw));
					else if (typeof raw === "string") receivedChunks.push(raw);
				}),
			),
		),
	);
	clean.defer(() => Promise.resolve(subFiber.interruptUnsafe()));

	await home.call("terminal.resize", { terminalId: opened.terminalId, cols: 100, rows: 30 });
	await home.call("terminal.write", {
		terminalId: opened.terminalId,
		data: "echo HUDSON_G26_PTY_MARKER\n",
	});
	await until(async () =>
		receivedChunks.join("").includes("HUDSON_G26_PTY_MARKER") ? true : undefined,
	);

	const { fetchRoom } = await openRoomClient(clean, home.home, threadId);
	const roomStreamPromise = fetchRoom(`/room/terminal?id=${opened.terminalId}&after=0`);
	await home.call("terminal.write", {
		terminalId: opened.terminalId,
		data: "echo HUDSON_ROOM_PTY_STREAM\n",
	});
	const roomStreamRes = await roomStreamPromise;
	expect(roomStreamRes.status).toBe(200);
	const roomStreamBody = (await roomStreamRes.json()) as { seq: number; chunks: string[] };
	expect(roomStreamBody.seq).toBeGreaterThan(0);
	expect(roomStreamBody.chunks.length).toBeGreaterThan(0);

	await home.call("terminal.close", { terminalId: opened.terminalId });

	let writeAfterCloseFailed = false;
	try {
		await home.call("terminal.write", { terminalId: opened.terminalId, data: "echo fail\n" });
	} catch {
		writeAfterCloseFailed = true;
	}
	expect(writeAfterCloseFailed).toBe(true);
}, 60000);

test("G-26: Outbox cancel/edit and room queue endpoint edit or cancel messages before dispatch", async () => {
	await using clean = new AsyncDisposableStack();
	const persistence = await Effect.runPromise(createVolatileClientPersistence());
	const scope = { accountId: "acct_g26", principalId: "prin_g26" };
	const outbox = await Effect.runPromise(createDurableOutbox(scope, persistence));

	await Effect.runPromise(
		outbox.enqueue({
			requestId: "req-edit-1",
			hostId: "host_1",
			threadId: "thr_1",
			operationKind: "thread.message",
			targetKey: "thread.submit:thr_1",
			payload: { thread: "thr_1", content: [{ type: "text", text: "Original queued text" }] },
		}),
	);
	await Effect.runPromise(
		outbox.enqueue({
			requestId: "req-cancel-2",
			hostId: "host_1",
			threadId: "thr_1",
			operationKind: "thread.message",
			targetKey: "thread.submit:thr_1",
			payload: { thread: "thr_1", content: [{ type: "text", text: "Should never send" }] },
		}),
	);

	const edited = await Effect.runPromise(
		outbox.editQueued("req-edit-1", {
			thread: "thr_1",
			content: [{ type: "text", text: "Edited queued text" }],
		}),
	);
	expect(edited.updated).toBe(true);

	const cancelled = await Effect.runPromise(outbox.cancel("req-cancel-2"));
	expect(cancelled.cancelled).toBe(true);

	const sentPayloads: string[] = [];
	await Effect.runPromise(
		outbox.dispatchOnce("win-1", {
			accepts: () => true,
			send: (rec) =>
				Effect.sync(() => {
					sentPayloads.push(rec.payloadJson);
					return { kind: "applied" as const, receipt: { ok: true } };
				}),
			reconcile: () => Effect.succeed({ kind: "unknown" as const }),
		}),
	);
	expect(sentPayloads.length).toBe(1);
	expect(sentPayloads[0]).toContain("Edited queued text");
	expect(sentPayloads[0]).not.toContain("Should never send");

	const { home } = await executive(clean, { scope: projectId });
	const threadId = await installFront(home);
	const { fetchRoom } = await openRoomClient(clean, home.home, threadId);
	const listRes = await fetchRoom("/room/queue", { method: "GET" });
	expect(listRes.status).toBe(200);
	const listBody = (await listRes.json()) as { items?: unknown[] };
	expect(Array.isArray(listBody.items)).toBe(true);

	const cancelMissing = await fetchRoom("/room/queue", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action: "cancel", requestId: "nonexistent-submission" }),
	});
	expect(cancelMissing.status).toBe(200);
}, 60000);

test("G-26: Room transcripts show real tool rows and PM receives actual attachment content", async () => {
	await using clean = new AsyncDisposableStack();
	let toolCalled = false;
	const { home, model } = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			if (!input.includes("Inspect the crate notes")) return "NO_REPLY";
			if (!toolCalled) {
				toolCalled = true;
				return [
					{
						id: "call_g26_ui_1",
						name: "ui_render",
						args: {
							title: "Crate checklist",
							summary: "Verified packing note",
							spec: JSON.stringify({
								root: "root",
								elements: {
									root: {
										type: "Text",
										props: { text: "Crate A confirmed." },
									},
								},
							}),
						},
					},
				];
			}
			return "Finished inspecting crate notes.";
		},
	});
	const threadId = await installFront(home);
	const room = await chromeRoom(clean, home, threadId);
	const { page, composer } = room;

	const attachmentContent = "ESPRESSO_PRIORITY_99: pack the espresso machine in crate A.\n";
	await page.getByLabel("Attach files").setInputFiles({
		name: "crates.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(attachmentContent),
	});
	await page
		.locator('[data-slot="attachment-chip"][data-attachment-state="done"]')
		.waitFor({ timeout: 15000 });

	await composer.fill("Inspect the crate notes");
	await page.getByRole("button", { name: "Send message" }).click();

	const modelRequest = await until(async () =>
		model.requests.find((req) => req.includes("Inspect the crate notes")),
	);
	expect(modelRequest).toContain("ESPRESSO_PRIORITY_99: pack the espresso machine in crate A.");

	await page
		.locator('[data-slot="tool-step"]')
		.first()
		.getByText("Showed “Crate checklist”", { exact: true })
		.waitFor({ timeout: 15000 });
}, 60000);

test("G-26: By-reference spec/HTML loaders, remote html-frame script, and ui-spec openFile work end-to-end", async () => {
	await using clean = new AsyncDisposableStack();
	const sandboxEnv = {
		DEPLOYMENT_ORIGIN: "https://app.hudson.example",
		APPS_ORIGIN: "https://hudson-sandbox.net",
	};
	const htmlResp = appsSandboxWorker.fetch(
		new Request("https://hudson-sandbox.net/html-frame.html"),
		sandboxEnv,
	);
	expect(htmlResp.status).toBe(200);
	const htmlDoc = await htmlResp.text();
	expect(htmlDoc).toContain('<script src="/html-frame.js"></script>');
	expect(htmlResp.headers.get("content-security-policy")).toContain("script-src 'self'");

	const jsResp = appsSandboxWorker.fetch(
		new Request("https://hudson-sandbox.net/html-frame.js"),
		sandboxEnv,
	);
	expect(jsResp.status).toBe(200);
	expect(jsResp.headers.get("content-type")).toContain("text/javascript");
	await jsResp.text();

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const ctx = await browser.newContext();
	const framePage = await ctx.newPage();
	await framePage.route("https://hudson-sandbox.net/**", async (route) => {
		const res = appsSandboxWorker.fetch(new Request(route.request().url()), sandboxEnv);
		const headersObj: Record<string, string> = {};
		res.headers.forEach((v, k) => {
			if (k.toLowerCase() !== "content-security-policy") headersObj[k] = v;
		});
		await route.fulfill({
			status: res.status,
			headers: headersObj,
			body: await res.text(),
		});
	});
	await framePage.route("https://app.hudson.example/**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "text/html",
			body: '<!doctype html><html><body><iframe id="f" src="https://hudson-sandbox.net/html-frame.html" sandbox="allow-scripts allow-same-origin"></iframe></body></html>',
		});
	});
	await framePage.goto("https://app.hudson.example/");
	const iframeLoc = framePage.frameLocator("#f");
	await iframeLoc.locator("#hudson-html-frame").waitFor({ state: "attached", timeout: 5000 });
	await framePage.evaluate(() => {
		const win = window as unknown as { __msgs: unknown[] };
		win.__msgs = [];
		window.addEventListener("message", (ev) => {
			win.__msgs.push(ev.data);
		});
		const iframe = document.getElementById("f") as HTMLIFrameElement;
		const contentWindow = iframe.contentWindow;
		if (!contentWindow) throw new Error("Missing iframe contentWindow");
		contentWindow.postMessage({ type: "hudson:theme", theme: "light", nonce: "n-42" }, "*");
		contentWindow.postMessage(
			{
				type: "hudson:render",
				nonce: "n-42",
				html: '<script>window.__xss=1</script><button id="act" data-hudson-action="approve" data-hudson-params=\'{"id":"p1"}\'>Approve</button>',
			},
			"*",
		);
	});
	await iframeLoc.locator("#act").waitFor({ timeout: 5000 });
	expect(await iframeLoc.locator("#hudson-html-frame script").count()).toBe(0);
	expect(await iframeLoc.locator("html").getAttribute("data-theme")).toBe("light");
	await iframeLoc.locator("#act").click();
	const bridged = await until(async () => {
		const msgs = await framePage.evaluate(
			() => (window as unknown as { __msgs: Record<string, unknown>[] }).__msgs,
		);
		const action = msgs.find((m) => m?.type === "hudson:action");
		return action
			? { action, sawResize: msgs.some((m) => m?.type === "hudson:resize") }
			: undefined;
	});
	expect(bridged.sawResize).toBe(true);
	expect(bridged.action).toMatchObject({
		type: "hudson:action",
		action: "approve",
		params: { id: "p1" },
		nonce: "n-42",
	});

	let sentOpenFileCard = false;
	const { home } = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			if (!input.includes("Show open file button")) return "NO_REPLY";
			if (!sentOpenFileCard) {
				sentOpenFileCard = true;
				return [
					{
						id: "call_open_file_1",
						name: "ui_render",
						args: {
							title: "Workspace files",
							summary: "Open plan file",
							spec: JSON.stringify({
								root: "btn",
								elements: {
									btn: {
										type: "Button",
										props: { label: "Open moving plan" },
										on: {
											press: {
												action: "openFile",
												params: { path: "notes/moving-plan.md" },
											},
										},
									},
								},
							}),
						},
					},
				];
			}
			return "Click the button to view moving-plan.md.";
		},
	});
	const threadId = await installFront(home);
	const { thread } = (await home.call("thread.get", { threadId })) as {
		thread: { directory_path: string };
	};
	const workspaceNotesDir = join(thread.directory_path, "workspace", "notes");
	await mkdir(workspaceNotesDir, { recursive: true });
	await writeFile(
		join(workspaceNotesDir, "moving-plan.md"),
		"# Moving Plan\n1. Pack espresso machine\n2. Label fragile boxes\n",
		"utf8",
	);

	const { fetchRoom } = await openRoomClient(clean, home.home, threadId);

	const specJson = JSON.stringify({
		root: "txt",
		elements: { txt: { type: "Text", props: { text: "Loaded by-reference spec!" } } },
	});
	const specBytes = new TextEncoder().encode(specJson);
	const specHash = new Bun.CryptoHasher("sha256").update(specBytes).digest("hex");
	const putSpecResp = await fetchRoom(
		`/room/blob?hash=${specHash}&size=${specBytes.byteLength}&mime=${encodeURIComponent("application/json")}&offset=0`,
		{ method: "POST", body: specBytes },
	);
	expect(putSpecResp.status).toBe(200);

	const htmlBody = "<article><h2>Loaded by-reference HTML!</h2></article>";
	const htmlBytes = new TextEncoder().encode(htmlBody);
	const htmlHash = new Bun.CryptoHasher("sha256").update(htmlBytes).digest("hex");
	const putHtmlResp = await fetchRoom(
		`/room/blob?hash=${htmlHash}&size=${htmlBytes.byteLength}&mime=${encodeURIComponent("text/html")}&offset=0`,
		{ method: "POST", body: htmlBytes },
	);
	expect(putHtmlResp.status).toBe(200);

	const fetchedSpecResp = await fetchRoom(`/room/blob?hash=${specHash}`);
	expect(fetchedSpecResp.status).toBe(200);
	expect(await fetchedSpecResp.text()).toBe(specJson);

	const fetchedHtmlResp = await fetchRoom(`/room/blob?hash=${htmlHash}`);
	expect(fetchedHtmlResp.status).toBe(200);
	expect(await fetchedHtmlResp.text()).toBe(htmlBody);

	await home.call("thread.submit", { thread: threadId, text: "Show open file button" });
	const room = await chromeRoom(clean, home, threadId);
	const openBtn = room.page.getByRole("button", { name: "Open moving plan" });
	await openBtn.waitFor({ timeout: 15000 });
	await openBtn.click();

	const dockPanel = room.page.locator('[data-slot="dock-panel"][data-kind="code"]').first();
	await dockPanel.waitFor({ timeout: 15000 });
	const dockText = await dockPanel.textContent();
	expect(dockText).toContain("Pack espresso machine");
	expect(dockText).toContain("Label fragile boxes");
}, 60000);

test("GET /room/file blocks symlink escapes, baseDir fallback, traversal, and public ingress", async () => {
	await using clean = new AsyncDisposableStack();
	const { home } = await executive(clean, {
		scope: projectId,
		script: () => "NO_REPLY",
	});
	const threadId = await installFront(home);
	const { thread } = (await home.call("thread.get", { threadId })) as {
		thread: { directory_path: string };
	};
	const baseDir = thread.directory_path;
	const workspaceDir = join(baseDir, "workspace");
	const outsideDir = await mkdtemp(join(tmpdir(), "hudson-room-file-outside-"));
	clean.defer(() => rm(outsideDir, { recursive: true, force: true }));
	const outsideSecret = join(outsideDir, "secret.txt");
	await writeFile(outsideSecret, "TOP_SECRET_OUTSIDE", "utf8");
	await writeFile(join(baseDir, "base-only.txt"), "BASE_DIR_ONLY", "utf8");
	await rm(workspaceDir, { recursive: true, force: true });

	const { room, fetchRoom } = await openRoomClient(clean, home.home, threadId);

	const noWorkspaceSqlite = await fetchRoom("/room/file?path=thread.sqlite");
	expect(noWorkspaceSqlite.status).toBe(404);
	const noWorkspaceBaseFile = await fetchRoom("/room/file?path=base-only.txt");
	expect(noWorkspaceBaseFile.status).toBe(404);

	await symlink(outsideDir, workspaceDir);
	const symlinkWorkspaceResp = await fetchRoom("/room/file?path=secret.txt");
	expect(symlinkWorkspaceResp.status).toBe(403);
	await rm(workspaceDir, { recursive: true, force: true });

	await mkdir(join(workspaceDir, "notes"), { recursive: true });
	await mkdir(join(workspaceDir, "subdir"), { recursive: true });
	await writeFile(join(workspaceDir, "inside.txt"), "hello workspace", "utf8");
	await writeFile(join(workspaceDir, "..notes.md"), "dotfile notes", "utf8");
	await writeFile(join(workspaceDir, "notes", "guide.pdf"), "%PDF-1.4\n", "utf8");
	await symlink(outsideSecret, join(workspaceDir, "escape.txt"));
	await symlink(join(workspaceDir, "inside.txt"), join(workspaceDir, "alias.txt"));
	await symlink(outsideDir, join(workspaceDir, "sub"));
	await symlink(join(outsideDir, "missing-target.txt"), join(workspaceDir, "dangling.txt"));

	const insideResp = await fetchRoom("/room/file?path=inside.txt");
	expect(insideResp.status).toBe(200);
	expect(insideResp.headers.get("cache-control")).toBe("no-store");
	expect(insideResp.headers.get("x-content-type-options")).toBe("nosniff");
	expect(insideResp.headers.get("referrer-policy")).toBe("no-referrer");
	expect(await insideResp.json()).toEqual({
		path: "inside.txt",
		mime: "text/plain; charset=utf-8",
		size: 15,
		text: "hello workspace",
	});

	const dotPrefixResp = await fetchRoom("/room/file?path=..notes.md");
	expect(dotPrefixResp.status).toBe(200);
	expect(await dotPrefixResp.json()).toMatchObject({
		path: "..notes.md",
		text: "dotfile notes",
	});

	const pdfResp = await fetchRoom("/room/file?path=notes/guide.pdf");
	expect(pdfResp.status).toBe(200);
	expect(await pdfResp.json()).toMatchObject({
		path: "notes/guide.pdf",
		mime: "application/pdf",
		base64: Buffer.from("%PDF-1.4\n", "utf8").toString("base64"),
	});

	for (const blockedPath of [
		"..",
		".",
		"../base-only.txt",
		"../thread.sqlite",
		"%2e%2e%2fthread.sqlite",
		"/etc/passwd",
		"escape.txt",
		"alias.txt",
		"sub/secret.txt",
		"dangling.txt",
	]) {
		const resp = await fetchRoom(`/room/file?path=${blockedPath}`);
		expect(resp.status).toBe(403);
	}

	expect((await fetchRoom("/room/file?path=missing.txt")).status).toBe(404);
	expect((await fetchRoom("/room/file?path=subdir")).status).toBe(400);
	expect((await fetchRoom("/room/file?path=inside.txt%00.txt")).status).toBe(400);
	expect((await fetchRoom("/room/file")).status).toBe(400);
	expect((await fetchRoom(`/room/file?path=${"a".repeat(513)}`)).status).toBe(400);
	room.close();

	const ingressAssetsDir = await mkdtemp(join(tmpdir(), "hudson-room-file-ingress-"));
	clean.defer(() => rm(ingressAssetsDir, { recursive: true, force: true }));
	let registeredPublicOrigin = "";
	let forwardPublic: ((request: Request) => Promise<Response>) | undefined;
	const ingressRoom = await serveOwnerRoom({
		home: home.home,
		threadId,
		assets: await buildWebApp(ingressAssetsDir),
		ingress: {
			zone: "https://rooms.hudson.test",
			register: (publicOrigin, forward) => {
				registeredPublicOrigin = publicOrigin;
				forwardPublic = forward;
				return () => {};
			},
		},
	});
	clean.defer(() => ingressRoom.close());
	expect(registeredPublicOrigin).toContain("https://");
	if (!forwardPublic) throw new Error("Ingress handler was not registered");

	const ingressParsed = new URL(ingressRoom.url);
	const ingressNonce = new URLSearchParams(ingressParsed.hash.slice(1)).get("room") ?? "";
	const ingressOpenResp = await forwardPublic(
		new Request(`${registeredPublicOrigin}/room/open`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${ingressNonce}`,
				origin: registeredPublicOrigin,
			},
		}),
	);
	expect(ingressOpenResp.status).toBe(200);
	const { session: ingressSession } = (await ingressOpenResp.json()) as { session: string };

	const publicInfoResp = await forwardPublic(
		new Request(`${registeredPublicOrigin}/room/info`, {
			headers: { authorization: `Bearer ${ingressSession}` },
		}),
	);
	expect(publicInfoResp.status).toBe(200);

	const publicFileResp = await forwardPublic(
		new Request(`${registeredPublicOrigin}/room/file?path=inside.txt`, {
			headers: { authorization: `Bearer ${ingressSession}` },
		}),
	);
	expect(publicFileResp.status).toBe(403);
}, 60000);
