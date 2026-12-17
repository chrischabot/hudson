import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { resolveHostLayout } from "@hudson/host/layout";
import { makeEdgeSession } from "@hudson/host/uplink";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	hkdfSha256,
	p256Keygen,
	p256Verify,
	randomBytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { openNotification, sealNotification } from "@hudson/protocol/notification-seal";
import * as Effect from "effect/Effect";
import { createAccount } from "./admin.ts";
import { hudson, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pem(label: string, der: ArrayBuffer): string {
	return `-----BEGIN ${label}-----\n${Buffer.from(der).toString("base64")}\n-----END ${label}-----\n`;
}

function jwtParts(token: string) {
	const [header, claims, signature] = token.split(".");
	return {
		header: JSON.parse(decoder.decode(base64UrlDecode(header ?? ""))) as Record<string, unknown>,
		claims: JSON.parse(decoder.decode(base64UrlDecode(claims ?? ""))) as Record<string, unknown>,
		signingInput: encoder.encode(`${header}.${claims}`),
		signature: base64UrlDecode(signature ?? ""),
	};
}

async function decryptWebPush(
	body: Uint8Array,
	userAgent: CryptoKeyPair,
	userAgentPublic: Uint8Array<ArrayBuffer>,
	authSecret: Uint8Array,
): Promise<string> {
	const salt = body.subarray(0, 16);
	const idLength = body[20] ?? 0;
	const serverPublic = toOwnedBytes(body.subarray(21, 21 + idLength));
	const peer = await crypto.subtle.importKey(
		"raw",
		serverPublic,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const shared = new Uint8Array(
		await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, userAgent.privateKey, 256),
	);
	const ikm = hkdfSha256(
		shared,
		authSecret,
		concatBytes(encoder.encode("WebPush: info\0"), userAgentPublic, serverPublic),
		32,
	);
	const cek = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
	const record = new Uint8Array(
		await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: nonce },
			key,
			toOwnedBytes(body.subarray(21 + idLength)),
		),
	);
	let end = record.length - 1;
	while (end > 0 && record[end] === 0) end--;
	expect(record[end]).toBe(0x02);
	return decoder.decode(record.subarray(0, end));
}

interface Delivered {
	readonly provider: "webpush" | "apns" | "fcm";
	readonly target: string;
	readonly headers: Record<string, string>;
	readonly payload: Record<string, unknown>;
}

test("SYS-12: a host notification is admitted once and dispatched through WebPush, APNs and FCM doubles with a recorded outcome per device", async () => {
	await using stack = new AsyncDisposableStack();

	const vapid = p256Keygen();
	const apnsKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const fcmKey = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const browser = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const browserPublic = new Uint8Array(await crypto.subtle.exportKey("raw", browser.publicKey));
	const browserAuth = randomBytes(16);

	const delivered: Delivered[] = [];
	const accessToken = `ya29.${base64UrlEncode(randomBytes(12))}`;
	let flakyCalls = 0;
	const providers = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const headers = Object.fromEntries(request.headers);
			if (url.pathname.startsWith("/wp/")) {
				const match = /^vapid t=([^,]+), k=(.+)$/u.exec(headers.authorization ?? "");
				if (!match) return new Response(null, { status: 401 });
				const jwt = jwtParts(match[1] ?? "");
				if (
					match[2] !== base64UrlEncode(vapid.publicKey) ||
					!p256Verify(vapid.publicKey, jwt.signingInput, jwt.signature) ||
					jwt.claims.aud !== url.origin ||
					(jwt.claims.exp as number) * 1000 <= Date.now()
				)
					return new Response(null, { status: 403 });
				if (url.pathname === "/wp/gone") return new Response(null, { status: 410 });
				expect(headers["content-encoding"]).toBe("aes128gcm");
				const plaintext = await decryptWebPush(
					new Uint8Array(await request.arrayBuffer()),
					browser,
					browserPublic,
					browserAuth,
				);
				delivered.push({
					provider: "webpush",
					target: url.pathname.slice(4),
					headers,
					payload: JSON.parse(plaintext) as Record<string, unknown>,
				});
				return new Response(null, { status: 201 });
			}
			if (url.pathname.startsWith("/3/device/")) {
				const jwt = jwtParts((headers.authorization ?? "").replace(/^bearer /u, ""));
				const valid = await crypto.subtle.verify(
					{ name: "ECDSA", hash: "SHA-256" },
					apnsKey.publicKey,
					jwt.signature,
					jwt.signingInput,
				);
				if (!valid || jwt.header.kid !== "KEY1234567" || jwt.claims.iss !== "TEAM123456")
					return Response.json({ reason: "InvalidProviderToken" }, { status: 403 });
				delivered.push({
					provider: "apns",
					target: decodeURIComponent(url.pathname.slice("/3/device/".length)),
					headers,
					payload: (await request.json()) as Record<string, unknown>,
				});
				return new Response(null, { status: 200 });
			}
			if (url.pathname === "/token") {
				const form = new URLSearchParams(await request.text());
				const jwt = jwtParts(form.get("assertion") ?? "");
				const valid = await crypto.subtle.verify(
					"RSASSA-PKCS1-v1_5",
					fcmKey.publicKey,
					jwt.signature,
					jwt.signingInput,
				);
				if (
					!valid ||
					form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
					jwt.claims.iss !== "pusher@hudson-test.iam.gserviceaccount.com" ||
					jwt.claims.scope !== "https://www.googleapis.com/auth/firebase.messaging"
				)
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				return Response.json({ access_token: accessToken, expires_in: 3600 });
			}
			if (url.pathname === "/v1/projects/hudson-test/messages:send") {
				if (headers.authorization !== `Bearer ${accessToken}`)
					return Response.json({ error: { code: 401 } }, { status: 401 });
				const message = (
					(await request.json()) as {
						message: { token: string; data: Record<string, string>; android: unknown };
					}
				).message;
				if (message.token === "fcm-flaky" && flakyCalls++ === 0)
					return Response.json({ error: { code: 503 } }, { status: 503 });
				delivered.push({
					provider: "fcm",
					target: message.token,
					headers,
					payload: message as unknown as Record<string, unknown>,
				});
				return Response.json({ name: "projects/hudson-test/messages/1" });
			}
			return new Response(null, { status: 404 });
		},
	});
	stack.defer(() => providers.stop(true));
	const providerOrigin = `http://127.0.0.1:${providers.port}`;

	const cp = await startControlPlane(stack, {
		PUSH_VAPID_PUBLIC_KEY: base64UrlEncode(vapid.publicKey),
		PUSH_VAPID_PRIVATE_KEY: base64UrlEncode(vapid.privateKey),
		PUSH_VAPID_SUBJECT: "mailto:push@hudson.invalid",
		WEBPUSH_TEST_ORIGIN: providerOrigin,
		APNS_TEAM_ID: "TEAM123456",
		APNS_KEY_ID: "KEY1234567",
		APNS_PRIVATE_KEY: pem(
			"PRIVATE KEY",
			await crypto.subtle.exportKey("pkcs8", apnsKey.privateKey),
		),
		APNS_TOPIC: "ai.hudson.app",
		APNS_ORIGIN: providerOrigin,
		FCM_PROJECT_ID: "hudson-test",
		FCM_CLIENT_EMAIL: "pusher@hudson-test.iam.gserviceaccount.com",
		FCM_PRIVATE_KEY: pem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", fcmKey.privateKey)),
		FCM_TOKEN_URI: `${providerOrigin}/token`,
		FCM_ORIGIN: providerOrigin,
	});
	const owner = await createAccount(cp.origin);
	const push = `/v1/accounts/${owner.account}/push`;

	const vapidKey = (await (await owner.call("GET", `${push}/vapid`)).json()) as {
		publicKey: string;
	};
	expect(vapidKey.publicKey).toBe(base64UrlEncode(vapid.publicKey));

	const subscriptions = [
		{
			subId: "sub_browser",
			transport: "webpush",
			endpoint: `${providerOrigin}/wp/browser`,
			keys: { p256dh: base64UrlEncode(browserPublic), auth: base64UrlEncode(browserAuth) },
		},
		{
			subId: "sub_browser_gone",
			transport: "webpush",
			endpoint: `${providerOrigin}/wp/gone`,
			keys: { p256dh: base64UrlEncode(browserPublic), auth: base64UrlEncode(browserAuth) },
		},
		{ subId: "sub_iphone", transport: "apns", endpoint: "apns-device-token-1", keys: {} },
		{ subId: "sub_android", transport: "fcm", endpoint: "fcm-flaky", keys: {} },
	];
	for (const subscription of subscriptions)
		expect((await owner.call("POST", push, subscription)).status).toBe(200);

	const home = await mkdtemp(join(tmpdir(), "hh-edge-push-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const config = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };
	const identity = await Effect.runPromise(loadOrCreateHostIdentity(resolveHostLayout(home)));
	const session = makeEdgeSession({
		controlOrigin: cp.origin,
		accountId: owner.account,
		principalId: config.hostPrincipalId,
		dpopPublicKey: identity.signingPublicJwk,
		dpopSigner: identity.signingPrivateKey,
	});

	const notificationId = `ntf_${Bun.randomUUIDv7()}`;
	const threadId = Bun.randomUUIDv7();
	const sealed = await Effect.runPromise(
		sealNotification(
			owner.account,
			{
				notificationId,
				hostId: config.hostId,
				threadId,
				kind: "question",
				title: "Deploy finished",
				body: "Should I promote build 4812 to production?",
			},
			[{ principalId: owner.admin.principalId, kx: owner.admin.kx.jwk }],
		),
	);
	const publish = (id: string) =>
		Effect.runPromise(
			session.authorizedFetch({
				method: "POST",
				path: `${push}/notify`,
				body: {
					header: {
						notificationId: id,
						threadId,
						kind: "question",
						urgency: "urgent",
						collapseTag: threadId,
						wraps: sealed.wraps,
					},
					sealed: base64UrlEncode(sealed.sealed),
				},
			}),
		);

	expect(
		(
			await owner.call("POST", `${push}/notify`, {
				header: { notificationId: "ntf_forged" },
				sealed: base64UrlEncode(sealed.sealed),
			})
		).status,
	).toBe(403);

	const first = await publish(notificationId);
	expect(first.status).toBe(202);
	expect(await first.json()).toMatchObject({ admitted: true, disposition: "deliver_inline" });

	const status = await waitFor(async () => {
		const res = await owner.call("GET", `${push}/notifications/${notificationId}`);
		const body = (await res.json()) as {
			state: string;
			receipts: { subId: string; status: string; providerStatus: number; attempt: number }[];
		};
		return body.state === "delivered" &&
			body.receipts.find((r) => r.subId === "sub_android")?.status === "sent"
			? body
			: undefined;
	}, 45_000);
	const receipts = new Map(status.receipts.map((r) => [r.subId, r]));
	expect(receipts.get("sub_browser")).toMatchObject({
		status: "sent",
		providerStatus: 201,
		attempt: 1,
	});
	expect(receipts.get("sub_browser_gone")).toMatchObject({
		status: "disabled",
		providerStatus: 410,
	});
	expect(receipts.get("sub_iphone")).toMatchObject({
		status: "sent",
		providerStatus: 200,
		attempt: 1,
	});
	expect(receipts.get("sub_android")).toMatchObject({
		status: "sent",
		providerStatus: 200,
		attempt: 2,
	});

	const active = (await (await owner.call("GET", push)).json()) as {
		subscriptions: { subId: string }[];
	};
	expect(active.subscriptions.map((s) => s.subId).sort()).toEqual(
		["sub_android", "sub_browser", "sub_iphone"].sort(),
	);

	expect(delivered.map((d) => d.provider).sort()).toEqual(["apns", "fcm", "webpush"]);
	for (const entry of delivered) {
		const visible = JSON.stringify(entry);
		expect(visible).not.toContain("Deploy finished");
		expect(visible).not.toContain("build 4812");
	}

	const web = delivered.find((d) => d.provider === "webpush");
	expect(web?.headers.urgency).toBe("high");
	expect(web?.payload).toMatchObject({
		id: notificationId,
		title: "Hudson",
		body: "Your agent has a question for you",
		threadId,
	});
	const opened = await Effect.runPromise(
		openNotification({
			account: owner.account,
			notificationId,
			sealed: base64UrlDecode(web?.payload.sealed as string),
			wrap: web?.payload.wrap as string,
			kxPrivateKey: owner.admin.kx.privateKey,
		}),
	);
	expect(opened).toMatchObject({
		title: "Deploy finished",
		body: "Should I promote build 4812 to production?",
		threadId,
	});

	const apns = delivered.find((d) => d.provider === "apns");
	expect(apns?.target).toBe("apns-device-token-1");
	expect(apns?.headers["apns-topic"]).toBe("ai.hudson.app");
	expect(apns?.headers["apns-push-type"]).toBe("alert");
	expect(apns?.headers["apns-priority"]).toBe("10");
	expect(apns?.headers["apns-collapse-id"]).toBeDefined();
	expect(apns?.payload).toMatchObject({
		aps: { "mutable-content": 1, "thread-id": threadId, alert: { title: "Hudson" } },
		hudson: { id: notificationId },
	});

	const fcm = delivered.find((d) => d.provider === "fcm");
	expect(fcm?.payload).toMatchObject({
		token: "fcm-flaky",
		data: { id: notificationId, title: "Hudson" },
		android: { priority: "HIGH" },
	});

	const replay = await publish(notificationId);
	expect(await replay.json()).toMatchObject({ admitted: true, disposition: "duplicate" });
	expect(delivered).toHaveLength(3);

	const resolved = await owner.call("POST", `${push}/notifications/${notificationId}/resolve`);
	expect(await resolved.json()).toEqual({ resolved: true });
}, 120_000);
