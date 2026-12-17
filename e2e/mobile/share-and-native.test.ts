import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import { startChannelHost, until } from "../channels/driver.ts";
import { createAccount } from "../edge/admin.ts";
import { hudson } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { startPushDoubles } from "./push-doubles.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

test("web share target populates the room composer and strips share parameters from the URL while diverting OAuth callbacks", async () => {
	await using stack = new AsyncDisposableStack();
	const model = startResponses(() => "Acknowledged.");
	stack.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	stack.defer(host.stop);

	const threadId = "thr_01J9SHARE00000000000000001";
	await host.call("thread.create", { threadId, title: "Inbox", inferenceProfileId: PROFILE });

	const out = await mkdtemp(join(tmpdir(), "hh-share-www-"));
	stack.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({ home: host.home, threadId, assets: await buildWebApp(out) });
	stack.defer(() => room.close());

	const browser = await chromium.launch({ channel: "chromium" });
	stack.defer(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-slot="composer"]').first().waitFor({ timeout: 30_000 });
	await until(
		async () =>
			(await page.evaluate(() => !!navigator.serviceWorker.controller)) ? true : undefined,
		15_000,
	);

	await page.evaluate(() => {
		const form = document.createElement("form");
		form.method = "POST";
		form.action = "/_share-target";
		form.enctype = "multipart/form-data";
		for (const [name, value] of [
			["title", "Field note"],
			["text", "Check Q4 margin"],
			["url", "https://example.invalid/q4"],
		] as const) {
			const input = document.createElement("input");
			input.name = name;
			input.value = value;
			form.appendChild(input);
		}
		document.body.appendChild(form);
		form.submit();
	});
	await page.waitForURL((url) => url.pathname === `/t/${threadId}`, { timeout: 15_000 });
	await until(
		async () => ((await page.evaluate(() => window.location.search)) === "" ? true : undefined),
		15_000,
	);
	const textarea = page.locator('[data-slot="composer"] textarea').first();
	await textarea.waitFor({ timeout: 15_000 });
	await until(
		async () => ((await textarea.inputValue()).includes("Check Q4 margin") ? true : undefined),
		15_000,
	);
	expect(await textarea.inputValue()).toBe(
		"Field note\nCheck Q4 margin\nhttps://example.invalid/q4",
	);
	expect(new URL(page.url()).search).toBe("");

	await page.evaluate(() => {
		const form = document.createElement("form");
		form.method = "POST";
		form.action = "/_share-target";
		form.enctype = "multipart/form-data";
		const input = document.createElement("input");
		input.name = "url";
		input.value = "http://127.0.0.1:43123/auth/callback?code=secret&state=nonce";
		form.appendChild(input);
		document.body.appendChild(form);
		form.submit();
	});
	await page.waitForURL((url) => url.pathname === "/share/sign-in", { timeout: 15_000 });
}, 120_000);

test("a mobile owner room uses native Capacitor plugins to register APNs push and ingest shared captures into the composer", async () => {
	await using stack = new AsyncDisposableStack();
	const doubles = await startPushDoubles(stack);
	const cp = await startControlPlane(stack, doubles.env);
	const owner = await createAccount(cp.origin);
	const push = `/v1/accounts/${owner.account}/push`;

	const home = await mkdtemp(join(tmpdir(), "hh-mob-room-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);

	const model = startResponses((request) => {
		const answered = (request.input as { call_id?: string; output?: string }[]).some(
			(item) => item.call_id === "mob-push-1" && typeof item.output === "string",
		);
		if (answered) return "Done.";
		return [
			{
				name: "exec_command",
				id: "mob-push-1",
				args: { cmd: "git push --force origin main; true", yield_time_ms: 30000 },
			},
		];
	});
	stack.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, {
		home,
		appOrigin: "https://app.hudson.test",
	});
	stack.defer(host.stop);

	const threadId = "thr_01J9M0BR00M000000000000001";
	await host.call("thread.create", {
		threadId,
		title: "Mobile Release",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId, setting: { level: "full" } });

	const out = await mkdtemp(join(tmpdir(), "hh-mob-room-www-"));
	stack.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		home,
		threadId,
		surface: "mobile",
		assets: await buildWebApp(out, { roomSurface: "mobile" }),
	});
	stack.defer(() => room.close());

	const browser = await chromium.launch({ channel: "chromium" });
	stack.defer(() => browser.close());
	const context = await browser.newContext({
		isMobile: true,
		hasTouch: true,
		viewport: { width: 393, height: 852 },
	});
	const apnsToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
	await context.addInitScript((token) => {
		const listeners = new Map<string, Set<(payload: unknown) => void>>();
		const acknowledged: string[] = [];
		let pendingCapture: { id: string; text: string } | null = null;
		const emit = (name: string, payload: unknown) => {
			for (const fn of listeners.get(name) ?? []) fn(payload);
		};
		Object.assign(globalThis, {
			__testNative: {
				acknowledged,
				deliverSharedCapture(id: string, text: string) {
					pendingCapture = { id, text };
					emit("sharedCapture", {});
				},
			},
			Capacitor: {
				Plugins: {
					HudsonShell: {
						addListener(name: string, fn: (payload: unknown) => void) {
							let set = listeners.get(name);
							if (!set) {
								set = new Set();
								listeners.set(name, set);
							}
							set.add(fn);
							return Promise.resolve({ remove: async () => void set?.delete(fn) });
						},
						notificationPermission: async () => ({ permission: "granted" }),
						currentPush: async () => ({}),
						registerPush: async () => ({ token, registered: true }),
						takeDeepLink: async () => ({}),
						takeNotificationActions: async () => ({ actions: [] }),
						sharedCapture: async () => pendingCapture,
						acknowledgeCapture: async ({ id }: { id: string }) => {
							acknowledged.push(id);
							if (pendingCapture?.id === id) pendingCapture = null;
						},
					},
					HudsonDevice: {
						state: async () => ({}),
					},
				},
			},
		});
	}, apnsToken);

	const page = await context.newPage();
	const subscribed = page.waitForResponse(
		(r) => r.request().method() === "POST" && r.url().endsWith("/room/push"),
		{ timeout: 30_000 },
	);
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	const answer = await subscribed;
	expect(answer.status(), await answer.text()).toBe(200);

	const listed = (await (await owner.call("GET", push)).json()) as {
		subscriptions: { subId: string; transport: string; endpoint: string }[];
	};
	expect(listed.subscriptions).toContainEqual(
		expect.objectContaining({ transport: "apns", endpoint: apnsToken }),
	);

	const textarea = page.locator('[data-slot="composer"] textarea').first();
	await textarea.waitFor({ timeout: 30_000 });

	await page.evaluate(() => {
		const bridge = (
			globalThis as unknown as {
				__testNative: { deliverSharedCapture: (id: string, text: string) => void };
			}
		).__testNative;
		bridge.deliverSharedCapture(
			"11111111-2222-4333-8444-555555555555",
			"Shared from Safari: check deployment checklist",
		);
	});
	await until(
		async () =>
			(await textarea.inputValue()).includes("Shared from Safari: check deployment checklist")
				? true
				: undefined,
		15_000,
	);
	expect(
		await page.evaluate(
			() =>
				(globalThis as unknown as { __testNative: { acknowledged: string[] } }).__testNative
					.acknowledged,
		),
	).toContain("11111111-2222-4333-8444-555555555555");

	await host.call("thread.submit", { threadId, text: "Force push main." });
	const delivery = await until(
		() => doubles.delivered.find((d) => d.provider === "apns" && d.target === apnsToken),
		60_000,
	);
	const aps = delivery.payload.aps as Record<string, unknown>;
	const hudsonPayload = delivery.payload.hudson as Record<string, unknown>;
	expect(aps["thread-id"]).toBe(threadId);
	expect(hudsonPayload.threadId).toBe(threadId);
	expect(typeof hudsonPayload.id).toBe("string");
	expect(JSON.stringify(delivery.payload)).not.toContain("git push");
}, 180_000);
