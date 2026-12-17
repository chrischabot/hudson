import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { controlWorker } from "@hudson/control";
import { roomSupervisor } from "@hudson/web/room-supervisor";
import { executive } from "../driver/executive.ts";
import { chromeRoom, traceRoomPage, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { startResponses } from "../fixtures/responses.ts";

const decide = (
	op: Awaited<ReturnType<typeof executive>>["op"],
	decisionId: string,
	question: string,
	options: string[],
) =>
	op("decision_open", { decisionId, foldKey: decisionId, question, options, authority: "owner" });

test("A lost decision acknowledgement reopens the same owner receipt after browser restart", async () => {
	await using resources = new AsyncDisposableStack();
	const { home, op } = await executive(resources);
	const room = await chromeRoom(resources, home, await installFront(home));
	await decide(op, "launch", "Release the build?", ["Release", "Wait"]);
	const applied = Promise.withResolvers<string>();
	await room.page.route(
		"**/room/submit",
		async (route) => {
			const res = await route.fetch();
			const reply = await res.json();
			if (reply.kind !== "answered") throw new Error("Home did not accept the original decision.");
			await route.abort("connectionreset");
			applied.resolve(route.request().postDataJSON().requestId);
		},
		{ times: 1 },
	);
	await room.page.getByRole("button", { name: "Release", exact: true }).click();
	const id = await applied.promise;
	const replay = room.page.waitForResponse(
		(r) => r.url().endsWith("/room/submit") && r.request().postDataJSON().requestId === id,
	);
	await room.page.reload({ waitUntil: "domcontentloaded" });
	expect(await (await replay).json()).toMatchObject({ kind: "answered" });
	await room.page.getByText("Answer received.", { exact: true }).waitFor();
	expect(await room.page.getByRole("button", { name: "Release", exact: true }).count()).toBe(0);
}, 30000);

test("A queued answer survives a bridge port change and renews its session before replaying the original revision", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, op } = await executive(stack);
	const denyStorage = () => {
		const original = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) {
			if (this === localStorage) throw new DOMException("Quota exceeded", "QuotaExceededError");
			return original.call(this, key, value);
		};
	};
	const surface = await chromeRoom(stack, home, await installFront(home), denyStorage);
	let page = surface.page;
	await decide(op, "travel", "Book travel?", ["Ship", "Wait"]);
	await page.goto(new URL(`/p/${projectId}/`, page.url()).href);
	await page.getByText("Book travel?", { exact: true }).waitFor();
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	await page.waitForFunction(() => !!navigator.serviceWorker.controller);
	await page.context().setOffline(true);
	await page.getByRole("button", { name: "Wait", exact: true }).click();
	await page.getByText("Selected Wait.", { exact: false }).waitFor();
	await page.getByRole("button", { name: "Ship", exact: true }).click();
	await page.getByText("Selected Ship.", { exact: false }).waitFor();
	await page.getByText("Answer saved on this device.", { exact: false }).waitFor();
	await page.evaluate(async () => {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open("hudson-room-binding");
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				const tx = db.transaction("room", "readwrite");
				const store = tx.objectStore("room");
				const key = "hudson:room-authority";
				const access = store.get(key);
				access.onsuccess = () =>
					store.put(JSON.stringify({ ...JSON.parse(access.result), session: "expired" }), key);
				tx.oncomplete = () => resolve();
				tx.onabort = () => reject(tx.error);
			});
		} finally {
			db.close();
		}
	});
	const context = page.context(),
		url = page.url();
	await page.close();
	page = await context.newPage();
	traceRoomPage(page);
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await page.getByText("Answer saved on this device.", { exact: false }).waitFor();
	expect(new URL(page.url()).pathname).toBe(`/p/${projectId}/`);
	const restarted = await surface.restartBridge();
	expect(restarted.bridgePort).not.toBe(surface.bridgePort);
	expect(new URL(restarted.url).origin).toBe(new URL(page.url()).origin);
	const renewal = page.waitForResponse((r) => r.url().endsWith("/room/renew") && r.ok());
	const replay = page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/submit") &&
			r.request().postDataJSON()?.decision?.displayed?.[0]?.id === "travel" &&
			r.ok(),
	);
	await page.context().setOffline(false);
	await renewal;
	const applied = await replay;
	expect(applied.request().postDataJSON().decision.optionIndex).toBe(0);
	expect(applied.request().postDataJSON().decision.displayed[0]).toMatchObject({
		version: 1,
		id: "travel",
	});
	expect(await applied.json()).toMatchObject({ kind: "answered" });
	await page.getByText("Answer received.", { exact: true }).waitFor();
}, 45000);

test("Unavailable device storage leaves the owner answer visibly unsaved", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, op } = await executive(stack);
	const { page } = await chromeRoom(stack, home, await installFront(home));
	await decide(op, "prior", "Keep the receipt?", ["Keep", "Discard"]);
	await page.getByRole("button", { name: "Keep", exact: true }).click();
	await page.getByText("Answer received.", { exact: true }).waitFor();
	await decide(op, "storage", "Store decision?", ["Confirm", "Wait"]);
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (value, key) {
			const request = put.call(this, value, key);
			if (this.name === "ui_receipts" && value.status === "queued") this.transaction.abort();
			return request;
		};
	});
	await page.getByRole("button", { name: "Confirm", exact: true }).waitFor();
	await page.context().setOffline(true);
	await page.getByRole("button", { name: "Confirm", exact: true }).click();
	await page
		.getByText("Your answer could not be saved on this device.", { exact: false })
		.waitFor();
	expect(await page.getByText("Answer saved on this device.", { exact: false }).count()).toBe(0);
	await page.context().setOffline(false);
	await page.waitForResponse(
		async (r) =>
			new URL(r.url()).pathname === "/room/events" && r.ok() && "state" in (await r.json()),
	);
	await visibleReceipt(
		page,
		page.getByText("Your answer could not be saved on this device.", { exact: false }),
	);
	await page.context().setOffline(false);
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.getByRole("button", { name: "Confirm", exact: true }).waitFor();
}, 30000);

test("A room without IndexedDB refuses an offline answer and keeps its authority out of Web Storage", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, op } = await executive(stack);
	const { page } = await chromeRoom(stack, home, await installFront(home), () =>
		Object.defineProperty(window, "indexedDB", { get: () => undefined }),
	);
	await decide(op, "device", "Confirm the plan?", ["Confirm", "Wait"]);
	const button = page.getByRole("button", { name: "Confirm", exact: true });
	await button.waitFor();
	expect(
		await page.evaluate(() =>
			[localStorage, sessionStorage].every(
				(store) => !store.getItem("hudson:room-authority") && !store.getItem("hudson:bound-room"),
			),
		),
	).toBe(true);
	await page.context().setOffline(true);
	await button.click();
	await visibleReceipt(page, page.getByText("Your answer could not be saved", { exact: false }));
}, 30000);

test("A channel handoff focuses its displayed decision revision and reports a superseded link", async () => {
	await using stack = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "hudson-slack-tls-"));
	stack.defer(() => rm(dir, { recursive: true, force: true }));
	const cert = join(dir, "cert.pem"),
		key = join(dir, "key.pem"),
		ticketKey = crypto.randomUUID();
	const generate = Bun.spawn(
		[
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-subj",
			"/CN=127.0.0.1",
			"-days",
			"1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	expect(await generate.exited).toBe(0);
	const address = Object.values(networkInterfaces())
		.flat()
		.find((a) => a?.family === "IPv4" && !a.internal)?.address;
	if (!address) throw new Error("A non-loopback client interface is required.");
	const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const privatePort = reserve.port;
	reserve.stop(true);
	const deployment = Bun.serve({
		hostname: address,
		port: 0,
		tls: { key: Bun.file(key), cert: Bun.file(cert) },
		fetch(req, server) {
			return controlWorker.fetch(req, {
				DEPLOYMENT_ORIGIN: server.url.origin,
				TICKET_KEY: ticketKey,
				TOKEN_SIGNING_KEY: ticketKey,
				ROOM_ZONE_ORIGIN: `https://rooms.hudson.test:${server.port}`,
				ROOM_INGRESS: {
					fetch: (request) => {
						const u = new URL(request.url);
						u.protocol = "http:";
						u.hostname = "127.0.0.1";
						u.port = String(privatePort);
						return fetch(u, {
							method: request.method,
							body: request.body,
							headers: request.headers,
							redirect: "manual",
							signal: request.signal,
						});
					},
				},
				HUB: {
					getByName() {
						throw new Error("Unexpected Hub request");
					},
				},
			});
		},
	});
	stack.defer(() => deployment.stop(true));
	const edge = pairedEdge(stack, undefined, { origin: deployment.url.origin, key: ticketKey });
	const model = startResponses();
	stack.defer(() => model.endpoint.stop(true));
	const { home } = await startMissionProject(
		stack,
		model.endpoint.url.origin,
		1,
		undefined,
		projectId,
		edge.config,
	);
	const carrier = await edge.attach(home);
	const thread = await installFront(home);
	const ingressConfig = {
		HUDSON_ROOM_ZONE_ORIGIN: `https://rooms.hudson.test:${deployment.port}`,
		HUDSON_ROOM_INGRESS_PORT: String(privatePort),
	};
	let supervisor = roomSupervisor(home.home, ingressConfig);
	stack.defer(() => supervisor.close());
	const publicLink = await supervisor.open(thread, "active", "web");
	const { page } = await chromeRoom(stack, home, thread, undefined, true, {
		url: publicLink,
		resolver: `MAP *.rooms.hudson.test ${address}`,
	});
	expect(new URL(page.url()).protocol).toBe("https:");
	expect(new URL(page.url()).hostname).toEndWith(".rooms.hudson.test");
	const approve =
		"Approve the release under the agreed terms with the full itemized recipient restrictions";
	const deadline = Date.now() + 60000;
	const open = (id: string, revision?: number) =>
		home.call("project.op", {
			projectId,
			op: "decision_open",
			args: {
				decisionId: id,
				foldKey: id,
				question: `Approve ${id}?`,
				options: [approve, "Wait"],
				authority: "owner",
				...(revision ? { expectedVersion: revision } : {}),
				...(id === "linked"
					? {
							approval: {
								option: approve,
								terms: {
									thread: opsThreadId,
									generation: 1,
									effectKey: "release",
									action: {
										op: "spend",
										recipient: "vendor",
										amountMinor: 100,
										currency: "USD",
										orderDigest: "a".repeat(64),
									},
									expiresMs: deadline + (revision ? 120000 : 0),
								},
							},
						}
					: {}),
			},
		});
	await open("first");
	await open("linked");
	const link = await until(
		async () =>
			carrier.slackMessages
				.flatMap((message) => message.blocks.flatMap((block) => block.elements ?? []))
				.find(
					(button) =>
						button.action_id === "open_link" &&
						button.url &&
						new URL(button.url).searchParams.get("decisionId") === "linked",
				)?.url,
	);
	const url = new URL(link);
	expect(url.origin).toBe(deployment.url.origin);
	expect(url.searchParams.get("revision")).toBe("1");
	await page.goto(url.href);
	await page.waitForFunction(
		() =>
			document.activeElement?.getAttribute("data-linked-decision") === "current" &&
			document.activeElement.textContent?.includes("Approve linked?"),
	);
	const target = page.locator('[data-linked-decision="current"]');
	await home.advance(61000);
	await open("linked", 1);

	await page.goto(url.href);
	await visibleReceipt(
		page,
		page.getByRole("status").filter({ hasText: "This decision link is stale" }),
	);
	expect(await target.count()).toBe(0);
	const active = page.locator("[data-decision-view]").filter({ hasText: "Approve linked?" });
	const activeDecision = await active.getAttribute("data-decision-view");
	if (activeDecision === null) throw new Error("Missing data-decision-view attribute");
	expect(JSON.parse(activeDecision).version).toBe(2);
	const first = page.locator("[data-decision-view]").filter({ hasText: "Approve first?" });
	await page.context().setOffline(true);
	await first.getByRole("button", { name: "Wait", exact: true }).click();
	await page.getByText("Answer saved on this device.", { exact: false }).waitFor();
	await supervisor.close();
	const blocker = Bun.serve({
		hostname: "127.0.0.1",
		port: Number(url.searchParams.get("port")),
		fetch: () => new Response(null, { status: 409 }),
	});
	stack.defer(() => blocker.stop(true));
	supervisor = roomSupervisor(home.home, ingressConfig);
	const rebound = await supervisor.open(thread, "active", "web", true);
	expect(new URL(rebound).origin).toBe(new URL(publicLink).origin);
	const replay = page.waitForResponse(
		(r) =>
			r.ok() &&
			r.url().endsWith("/room/submit") &&
			r.request().postDataJSON()?.decision?.selectedId === "first",
	);
	await page.context().setOffline(false);
	const answer = await (await replay).json();
	expect(answer).toMatchObject({ kind: "answered", decision: { id: "first" } });
	await first.waitFor({ state: "detached" });
}, 30000);
