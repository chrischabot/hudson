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

interface WorkerNotificationScope {
	readonly registration: {
		readonly getNotifications: () => Promise<readonly Notification[]>;
	};
	readonly dispatchEvent: (event: Event) => boolean;
	readonly NotificationEvent: new (
		type: string,
		init: { readonly notification: Notification },
	) => Event;
}

test("a browser room subscribes to web push through its host, and clicking the approval notification brings the room back to that thread", async () => {
	await using stack = new AsyncDisposableStack();
	const doubles = await startPushDoubles(stack);
	const cp = await startControlPlane(stack, doubles.env);
	const owner = await createAccount(cp.origin);
	const push = `/v1/accounts/${owner.account}/push`;

	const home = await mkdtemp(join(tmpdir(), "hh-web-push-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);

	const model = startResponses((request) => {
		const answered = (request.input as { call_id?: string; output?: string }[]).some(
			(item) => item.call_id === "push-1" && typeof item.output === "string",
		);
		if (answered) return "Pushed.";
		return [
			{
				name: "exec_command",
				id: "push-1",
				args: { cmd: "git push --force origin main; true", yield_time_ms: 30000 },
			},
		];
	});
	stack.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, { home });
	stack.defer(host.stop);

	const threadId = "thr_01J9WEBPXSH000000000000001";
	await host.call("thread.create", { threadId, title: "Release", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });

	const out = await mkdtemp(join(tmpdir(), "hh-web-push-www-"));
	stack.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({ home, threadId, assets: await buildWebApp(out) });
	stack.defer(() => room.close());
	const origin = new URL(room.url).origin;

	const browser = await chromium.launch({ channel: "chromium" });
	stack.defer(() => browser.close());
	const context = await browser.newContext();
	await context.grantPermissions(["notifications"], { origin });
	await context.addInitScript((subscription) => {
		const fake = {
			endpoint: subscription.endpoint,
			expirationTime: null,
			options: { userVisibleOnly: true },
			toJSON: () => ({ ...subscription, expirationTime: null }),
			unsubscribe: async () => true,
		};
		let subscribed = false;
		if (typeof PushManager !== "undefined") {
			PushManager.prototype.getSubscription = async () =>
				(subscribed ? fake : null) as PushSubscription | null;
			PushManager.prototype.subscribe = async (options) => {
				if (!options?.userVisibleOnly || !options.applicationServerKey)
					throw new Error("A room must ask for user-visible pushes under the account's VAPID key");
				subscribed = true;
				return fake as unknown as PushSubscription;
			};
		}
	}, doubles.browserSubscription);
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
	const mine = listed.subscriptions.find(
		(s) => s.endpoint === doubles.browserSubscription.endpoint,
	);
	expect(mine).toMatchObject({ transport: "webpush" });
	expect(mine?.subId).toMatch(/^sub_[0-9a-f]{24}$/u);

	const cdp = await context.newCDPSession(page);
	const registrations = new Map<string, string>();
	cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations: updated }) => {
		for (const r of updated) if (!r.isDeleted) registrations.set(r.scopeURL, r.registrationId);
	});
	await cdp.send("ServiceWorker.enable");
	const registrationId = await until(() => registrations.get(`${origin}/`), 15_000);
	await until(
		async () =>
			(await page.evaluate(() => !!navigator.serviceWorker.controller)) ? true : undefined,
		15_000,
	);

	await page.evaluate(() => {
		history.pushState(null, "", "/today");
		dispatchEvent(new PopStateEvent("popstate"));
	});
	expect(new URL(page.url()).pathname).toBe("/today");

	await host.call("thread.submit", { threadId, text: "Force push main." });
	const delivery = await until(
		() =>
			doubles.delivered.find((d) => d.provider === "webpush" && d.payload.threadId === threadId),
		60_000,
	);
	expect(delivery.target).toBe("browser");
	expect(JSON.stringify(delivery.payload)).not.toContain("git push");
	const notificationId = String(delivery.payload.id);

	await cdp.send("ServiceWorker.deliverPushMessage", {
		origin,
		registrationId,
		data: JSON.stringify(delivery.payload),
	});
	const [worker] = context.serviceWorkers();
	if (!worker) throw new Error("The room's service worker is not running");
	const shown = await until(
		() =>
			worker.evaluate(async () => {
				const scope = self as unknown as WorkerNotificationScope;
				const [n] = await scope.registration.getNotifications();
				return n ? { title: n.title, data: n.data as Record<string, string> } : undefined;
			}),
		15_000,
	);
	expect(shown.data).toMatchObject({ notificationId, threadId, route: `/t/${threadId}` });

	const opened = page.waitForURL((url) => url.pathname === `/t/${threadId}`, { timeout: 15_000 });
	await worker.evaluate(async () => {
		const scope = self as unknown as WorkerNotificationScope;
		const [notification] = await scope.registration.getNotifications();
		if (!notification) throw new Error("The notification vanished before the click");
		scope.dispatchEvent(new scope.NotificationEvent("notificationclick", { notification }));
	});
	await opened;
	expect(new URL(page.url()).searchParams.get("n")).toBe(notificationId);
	await page.locator('[data-slot="composer"]').first().waitFor({ timeout: 30_000 });
	expect(
		await worker.evaluate(
			async () =>
				(await (self as unknown as WorkerNotificationScope).registration.getNotifications()).length,
		),
	).toBe(0);
}, 180_000);
