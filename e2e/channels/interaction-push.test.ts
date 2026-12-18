import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { openNotification } from "@hudson/protocol/notification-seal";
import * as Effect from "effect/Effect";
import { createAccount } from "../edge/admin.ts";
import { hudson } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { startChannelHost, until } from "./driver.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const hhmm = (hour: number) => `${String((hour + 24) % 24).padStart(2, "0")}:00`;

interface ApnsDelivery {
	readonly token: string;
	readonly payload: { aps: Record<string, unknown>; hudson: Record<string, unknown> };
}

test("a held call raises a sealed push on the owner's phone, focus silences it for a focused thread, and quiet hours defer it", async () => {
	await using stack = new AsyncDisposableStack();
	const apnsKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const delivered: ApnsDelivery[] = [];
	const apns = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (!url.pathname.startsWith("/3/device/")) return new Response(null, { status: 404 });
			delivered.push({
				token: decodeURIComponent(url.pathname.slice("/3/device/".length)),
				payload: (await request.json()) as ApnsDelivery["payload"],
			});
			return new Response(null, { status: 200 });
		},
	});
	stack.defer(() => apns.stop(true));
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", apnsKey.privateKey));
	const cp = await startControlPlane(stack, {
		APNS_TEAM_ID: "TEAM123456",
		APNS_KEY_ID: "KEY1234567",
		APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString("base64")}\n-----END PRIVATE KEY-----\n`,
		APNS_TOPIC: "ai.hudson.app",
		APNS_ORIGIN: `http://127.0.0.1:${apns.port}`,
	});
	const owner = await createAccount(cp.origin);
	const push = `/v1/accounts/${owner.account}/push`;
	expect(
		(
			await owner.call("POST", push, {
				subId: "sub_phone",
				transport: "apns",
				endpoint: "apns-phone-token",
				keys: {},
			})
		).status,
	).toBe(200);

	const home = await mkdtemp(join(tmpdir(), "hh-chan-push-"));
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
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, {
		home,
		appOrigin: "https://app.hudson.test",
	});
	stack.defer(host.stop);

	const hold = async (threadId: string, title: string) => {
		await host.call("thread.create", { threadId, title, inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Force push main." });
		await until(async () => {
			const { interactions } = (await host.call("interaction.list", { threadId })) as {
				interactions: { status: string }[];
			};
			return interactions.some((i) => i.status === "open") ? true : undefined;
		}, 45000);
	};
	const hubDb = cp.hubDb(owner.account);
	const jobFor = (threadId: string) =>
		until(
			() =>
				(hubDb
					.query("SELECT state, kind, urgency FROM push_jobs WHERE thread_id = ?")
					.get(threadId) as { state: string; kind: string; urgency: string } | null) ?? undefined,
			30000,
		);

	const visible = "thr_01J9CHAN000000000000000911";
	await hold(visible, "Release");
	const phone = await until(
		() => delivered.find((d) => d.payload.aps["thread-id"] === visible),
		45000,
	);
	expect(phone.token).toBe("apns-phone-token");
	expect(JSON.stringify(phone)).not.toContain("git push");
	const opened = await Effect.runPromise(
		openNotification({
			account: owner.account,
			notificationId: String(phone.payload.hudson.id),
			sealed: base64UrlDecode(String(phone.payload.hudson.sealed)),
			wrap: String(phone.payload.hudson.wrap),
			kxPrivateKey: owner.admin.kx.privateKey,
		}),
	);
	expect(opened).toMatchObject({
		kind: "approval",
		threadId: visible,
		link: `https://app.hudson.test/t/${visible}`,
	});
	expect(`${opened.title}\n${opened.body}`).toContain("git push --force");

	const focused = "thr_01J9CHAN000000000000000912";
	const focus = await owner.call("PUT", `${push}/preferences`, {
		timezone: "UTC",
		quietHours: null,
		focus: { threads: [focused], until: Date.now() + 3_600_000 },
	});
	expect(focus.status).toBe(200);
	await hold(focused, "Focused");
	expect(await jobFor(focused)).toMatchObject({ state: "suppressed", urgency: "normal" });

	const hour = new Date().getUTCHours();
	const quiet = await owner.call("PUT", `${push}/preferences`, {
		timezone: "UTC",
		quietHours: { start: hhmm(hour), end: hhmm(hour + 1) },
		focus: null,
	});
	expect(quiet.status).toBe(200);
	expect(await (await owner.call("GET", `${push}/preferences`)).json()).toMatchObject({
		timezone: "UTC",
		quietHours: { start: hhmm(hour), end: hhmm(hour + 1) },
		focus: null,
		revision: 2,
	});
	const late = "thr_01J9CHAN000000000000000913";
	await hold(late, "Late");
	expect(await jobFor(late)).toMatchObject({ state: "quiet_queued", urgency: "normal" });

	setSystemTime(new Date(Date.now() + 250));
	try {
		await cp.hub(owner.account).alarm();
	} finally {
		setSystemTime();
	}
	expect(delivered.map((d) => d.payload.aps["thread-id"])).toEqual([visible]);
}, 180_000);
