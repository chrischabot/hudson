import { describe, expect, test } from "bun:test";
import {
	AccountHub,
	CHANNEL_MEDIA_TICKET_DOMAIN,
	computeRegistrationInvite,
	createHookPublicToken,
	hookTokenDigest,
	type InMemoryWebSocketPort,
	makeInMemoryWebSocketPair,
	makeMemoryR2Bucket,
	mediaObjectKey,
	openChannelOffer,
	SMTP_REJECT_OVERSIZED,
	SMTP_REJECT_UNAVAILABLE,
	SMTP_REJECT_UNKNOWN,
	type WebSocketUpgradeResponse,
} from "@hudson/hub";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	hexEncode,
	hmacSha256,
	p256Keygen,
	p256Sign,
	randomBytes,
	sha256,
	signatureToDer,
} from "@hudson/protocol/crypto";
import { createDpopProof } from "@hudson/protocol/dpop";
import {
	decodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	mailAckCodes,
	R11_OFFLOAD_THRESHOLD_BYTES,
} from "@hudson/protocol/hub";
import type { KeeperMachineState } from "@hudson/protocol/keeper";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	hostIdFromSigningKey,
	jwkThumbprint,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import { makeTestTiming } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	AccountHubObject,
	appsSandboxWorker,
	ChannelGatewayObject,
	type CloudflareInboundEmailMessage,
	type ControlWorkerEnv,
	controlWorker,
	defaultAppsSandbox,
	defaultControlWorker,
	handleControlEmail,
	handleControlFetch,
	IngestShardObject,
	isolatedAppsOrigin,
	MOBILE_ENROLLMENT_ORIGIN,
	SandboxKeeperObject,
	sanitizeForwardedHeaders,
	shardBucketName,
} from "../src/index.ts";
import { makeSqliteDO } from "./durable-fixture.ts";

class TestClock {
	readonly handle: ReturnType<typeof makeTestTiming>;
	constructor(initialMs: number) {
		this.handle = makeTestTiming({ initialWallMs: initialMs });
	}
	get nowMs(): number {
		return this.handle.clock.currentTimeMillisUnsafe();
	}
	advance(ms: number) {
		this.handle.advanceWallMs(ms);
	}
	layer(): Layer.Layer<never> {
		const immediateClock: Clock.Clock = {
			...this.handle.clock,
			sleep: (duration) =>
				Effect.sync(() => {
					const ms = typeof duration === "number" ? duration : 1;
					if (Number.isFinite(ms) && ms > 0) this.handle.advanceWallMs(ms);
				}),
		};
		return Layer.succeed(Clock.Clock, immediateClock);
	}
}

async function generateSigningKeySecret(): Promise<string> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	]);
	const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	return JSON.stringify(privateJwk);
}

function makeFixtureEnv(signingSecret: string, clock: TestClock) {
	const hubs = new Map<string, AccountHub>();
	const shards = new Map<string, IngestShardObject>();
	const blobs = makeMemoryR2Bucket();
	const capturedHubRequests: Request[] = [];
	const shardHandlers = new Map<string, (req: Request) => Promise<Response>>();
	const channelCalls: Request[] = [];

	const getOrCreateShard = (name: string): IngestShardObject => {
		let s = shards.get(name);
		if (!s) {
			s = new IngestShardObject(makeSqliteDO(name).cfState, {
				HUB_MASTER_KEY: "fixture-hub-master-secret-at-least-32-bytes",
				HOOK_URL_KEY: "hook-and-media-signing-secret-at-least-32-bytes",
				BLOBS: blobs,
			});
			shards.set(name, s);
		}
		return s;
	};

	const wsPairs: {
		readonly client: InMemoryWebSocketPort;
		readonly server: InMemoryWebSocketPort;
	}[] = [];

	const getOrCreateHub = (name: string): AccountHub => {
		let hub = hubs.get(name);
		if (!hub) {
			hub = new AccountHub(makeSqliteDO(name), {
				accountId: name,
				masterSecret: randomBytes(32),
				r2: blobs,
				webSocketPairFactory: () => {
					const pair = makeInMemoryWebSocketPair();
					wsPairs.push(pair);
					return pair;
				},
			});
			hubs.set(name, hub);
		}
		return hub;
	};

	const env: ControlWorkerEnv = {
		ACCOUNT_CREATION: "invite",
		ACCOUNT_INVITE_KEY: "invite-secret-control",
		TOKEN_SIGNING_KEY: signingSecret,
		TICKET_KEY: "ticket-signing-secret-at-least-32-bytes-long",
		HOOK_URL_KEY: "hook-and-media-signing-secret-at-least-32-bytes",
		DEPLOYMENT_ORIGIN: "https://api.hudson.example",
		APPS_ORIGIN: "https://hudson-sandbox.net",
		INBOUND_EMAIL_DOMAIN: "mail.hudson.example",
		CMD_POLL_OFFSETS_MS: [1, 2, 3],
		BLOBS: blobs,
		HUB: {
			getByName(name) {
				const hub = getOrCreateHub(name);
				return {
					async fetch(req) {
						capturedHubRequests.push(req);
						return Effect.runPromise(hub.handleFetch(req).pipe(Effect.provide(clock.layer())));
					},
				};
			},
		},
		SHARD: {
			getByName(name) {
				return {
					async fetch(req) {
						const handler = shardHandlers.get(name);
						if (handler) return handler(req);
						return getOrCreateShard(name).fetch(req);
					},
				};
			},
		},
		CHANNELS: {
			getByName() {
				return {
					async fetch(req) {
						channelCalls.push(req);
						return Response.json({ ok: true }, { status: 200 });
					},
				};
			},
		},
	};

	return {
		env,
		hubs,
		blobs,
		capturedHubRequests,
		shardHandlers,
		channelCalls,
		wsPairs,
		getOrCreateHub,
	};
}

describe("@hudson/control Worker E2E invariants", () => {
	test("1. Trusted proof-header spoofing rejection, apps-origin isolation & sandbox headers, mobile CORS", async () => {
		const clock = new TestClock(1_760_000_000_000);
		const secret = await generateSigningKeySecret();
		const { env } = makeFixtureEnv(secret, clock);
		const runFetch = (req: Request) =>
			Effect.runPromise(handleControlFetch(req, env).pipe(Effect.provide(clock.layer())));

		const stripped = sanitizeForwardedHeaders(
			new Headers({
				"x-hudson-account": "acct_spoofed",
				"X-Hudson-Principal": "p_spoofed",
				"x-hudson-proof": '{"spoof":true}',
				authorization: "DPoP fake",
				dpop: "fake",
				"hudson-invite": "fake",
				cookie: "sid=evil",
				"content-type": "application/json",
			}),
		);
		expect(stripped.has("x-hudson-account")).toBe(false);
		expect(stripped.has("x-hudson-principal")).toBe(false);
		expect(stripped.has("x-hudson-proof")).toBe(false);
		expect(stripped.has("authorization")).toBe(false);
		expect(stripped.has("dpop")).toBe(false);
		expect(stripped.has("hudson-invite")).toBe(false);
		expect(stripped.has("cookie")).toBe(false);
		expect(stripped.get("content-type")).toBe("application/json");

		const spoofAttempt = await runFetch(
			new Request("https://api.hudson.example/v1/cmd", {
				method: "POST",
				headers: {
					"x-hudson-account": "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
					"x-hudson-principal": "p_aaaaaaaaaaaaaaaaaaaa",
					"x-hudson-proof": '{"thumbprint":"spoof"}',
				},
				body: JSON.stringify({ host: "host_1", requestId: "r1", sealed: "AA" }),
			}),
		);
		expect(spoofAttempt.status).toBe(401);

		expect(
			isolatedAppsOrigin("https://apps.hudson.example", "https://api.hudson.example"),
		).toBeUndefined();
		expect(
			isolatedAppsOrigin("http://hudson-sandbox.net", "https://api.hudson.example"),
		).toBeUndefined();
		expect(isolatedAppsOrigin("https://hudson-sandbox.net", "https://api.hudson.example")).toBe(
			"https://hudson-sandbox.net",
		);

		const atAppsHost = await runFetch(new Request("https://hudson-sandbox.net/v1/version"));
		expect(atAppsHost.status).toBe(403);

		const carriesAppsOrigin = await runFetch(
			new Request("https://api.hudson.example/v1/version", {
				headers: { origin: "https://hudson-sandbox.net" },
			}),
		);
		expect(carriesAppsOrigin.status).toBe(403);

		const sandboxEnv = {
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
		};
		const sandboxFrame = appsSandboxWorker.fetch(
			new Request("https://hudson-sandbox.net/html-frame.html"),
			sandboxEnv,
		);
		expect(sandboxFrame.status).toBe(200);
		expect(sandboxFrame.headers.get("content-security-policy")).toContain(
			"frame-ancestors https://api.hudson.example",
		);
		expect(sandboxFrame.headers.get("content-security-policy")).toContain("sandbox");
		const sandboxWrongHost = appsSandboxWorker.fetch(
			new Request("https://api.hudson.example/html-frame.html"),
			sandboxEnv,
		);
		expect(sandboxWrongHost.status).toBe(404);

		const preflightPairing = await runFetch(
			new Request("https://api.hudson.example/v1/pairings", {
				method: "OPTIONS",
				headers: {
					origin: MOBILE_ENROLLMENT_ORIGIN,
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization, dpop, pairing-receipt",
				},
			}),
		);
		expect(preflightPairing.status).toBe(204);
		expect(preflightPairing.headers.get("access-control-allow-origin")).toBe(
			MOBILE_ENROLLMENT_ORIGIN,
		);
		expect(preflightPairing.headers.get("access-control-expose-headers")).toBe(
			"DPoP-Nonce, Retry-After",
		);

		const preflightBadHeader = await runFetch(
			new Request("https://api.hudson.example/v1/pairings", {
				method: "OPTIONS",
				headers: {
					origin: MOBILE_ENROLLMENT_ORIGIN,
					"access-control-request-method": "POST",
					"access-control-request-headers": "x-evil-header",
				},
			}),
		);
		expect(preflightBadHeader.status).toBe(403);
	});

	test("2. End-to-end register -> token -> WS ticket & upgrade (426 + query strip) -> /v1/cmd 202 polling -> OAuth callback sealing -> blob range/multipart -> 300s media tickets -> email routing", async () => {
		const clock = new TestClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const { env, blobs, capturedHubRequests, shardHandlers, getOrCreateHub } = makeFixtureEnv(
			secret,
			clock,
		);
		const runFetch = (req: Request) =>
			Effect.runPromise(handleControlFetch(req, env).pipe(Effect.provide(clock.layer())));
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://api.hudson.example",
				rpId: "api.hudson.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
					sig: adminSig.jwk,
					kx: adminKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["admin"],
					notAfter: null,
					via: "genesis",
				},
			},
			adminSig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);

		const regRes = await runFetch(
			new Request("https://api.hudson.example/v1/register", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"hudson-invite": computeRegistrationInvite(env.ACCOUNT_INVITE_KEY ?? ""),
				},
				body: JSON.stringify({ entries: [genesis] }),
			}),
		);
		expect(regRes.status).toBe(201);

		const hostSig = p256Keygen();
		const hostKx = p256Keygen();
		const hostPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const hostId = hostIdFromSigningKey(hostSig.jwk);
		const addHostEntry = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostPrinId,
					kind: "host",
					role: "host",
					name: "Dev Host",
					sig: hostSig.jwk,
					kx: hostKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			adminSig.privateKey,
		);
		await runEffect(
			getOrCreateHub(accountId).account.membership.appendEntries({
				accountId,
				entries: [addHostEntry],
			}),
		);

		const dpopFor = (method: string, url: string, accessToken?: string) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: adminSig.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					adminSig.privateKey,
				),
			);

		const tokUrl = "https://api.hudson.example/v1/token";
		const tokRes = await runFetch(
			new Request(tokUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					dpop: await dpopFor("POST", tokUrl),
				},
				body: JSON.stringify({ account: accountId, principal: adminId }),
			}),
		);
		expect(tokRes.status).toBe(200);
		const tokBody = (await tokRes.json()) as {
			readonly access_token: string;
			readonly token_type: string;
			readonly expires_in: number;
		};
		expect(tokBody.token_type).toBe("DPoP");
		const accessToken = tokBody.access_token;

		const jwksRes = await runFetch(new Request("https://api.hudson.example/.well-known/jwks.json"));
		expect(jwksRes.status).toBe(200);
		const jwks = (await jwksRes.json()) as { readonly keys: readonly unknown[] };
		expect(jwks.keys.length).toBeGreaterThanOrEqual(1);

		const ticketUrl = "https://api.hudson.example/v1/hub/ticket";
		const listenerAsDevice = await runFetch(
			new Request(`${ticketUrl}?role=listener`, {
				method: "POST",
				headers: {
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("POST", `${ticketUrl}?role=listener`, accessToken),
				},
			}),
		);
		expect(listenerAsDevice.status).toBe(403);

		const ticketRes = await runFetch(
			new Request(ticketUrl, {
				method: "POST",
				headers: {
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("POST", ticketUrl, accessToken),
				},
			}),
		);
		expect(ticketRes.status).toBe(200);
		const { ticket, expires_in: ticketTtl } = (await ticketRes.json()) as {
			readonly ticket: string;
			readonly expires_in: number;
		};
		expect(ticketTtl).toBeLessThanOrEqual(60);

		const wrongProto = await runFetch(
			new Request(`https://api.hudson.example/v1/ws?t=${encodeURIComponent(ticket)}`, {
				headers: { upgrade: "websocket", "sec-websocket-protocol": "hudson.hub.v0" },
			}),
		);
		expect(wrongProto.status).toBe(426);
		const protoDesc = (await wrongProto.json()) as { readonly hubSubprotocol: string };
		expect(protoDesc.hubSubprotocol).toBe(HUB_SUBPROTOCOL);

		const goodUpgrade = (await runFetch(
			new Request(`https://api.hudson.example/v1/ws?t=${encodeURIComponent(ticket)}`, {
				headers: { upgrade: "websocket", "sec-websocket-protocol": HUB_SUBPROTOCOL },
			}),
		)) as WebSocketUpgradeResponse;
		expect(goodUpgrade.status).toBe(101);
		const upgradedClient = goodUpgrade.webSocket as InMemoryWebSocketPort;
		expect(upgradedClient).toBeDefined();
		const helloOnClient = decodeHubBinaryFrame(upgradedClient.received[0] as Uint8Array, "toPeer");
		expect(helloOnClient.kind).toBe("HELLO");
		const forwardedWsReq = capturedHubRequests[capturedHubRequests.length - 1];
		if (!forwardedWsReq) throw new Error("Expected forwarded WS request");
		expect(new URL(forwardedWsReq.url).search).toBe("");
		expect(forwardedWsReq.headers.get("x-hudson-account")).toBe(accountId);

		const cmdUrl = "https://api.hudson.example/v1/cmd";
		const cmdPending = await runFetch(
			new Request(cmdUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("POST", cmdUrl, accessToken),
				},
				body: JSON.stringify({
					host: hostId,
					requestId: "cmd-poll-1",
					sealed: base64UrlEncode(randomBytes(64)),
				}),
			}),
		);
		expect(cmdPending.status).toBe(202);
		const pendingJson = (await cmdPending.json()) as { readonly queued: boolean };
		expect(pendingJson.queued).toBe(true);

		const hubInst = getOrCreateHub(accountId);
		await runEffect(hubInst.account.mailbox.offerPendingForHost({ hostId, connId: "c1" }));
		await runEffect(
			hubInst.account.mailbox.ackMail({
				hostId,
				connId: "c1",
				requestId: "cmd-poll-1",
				status: mailAckCodes.applied,
			}),
		);

		const oauthState = base64UrlEncode(
			new TextEncoder().encode(
				JSON.stringify({ account: accountId, host: hostId, state: "st-42" }),
			),
		);
		const oauthRes = await runFetch(
			new Request(
				`https://api.hudson.example/v1/oauth/callback?code=authcode99&state=${oauthState}`,
			),
		);
		expect(oauthRes.status).toBe(200);
		expect(oauthRes.headers.get("content-type")).toContain("text/html");
		expect(await runEffect(hubInst.account.mailbox.countPendingForHost(hostId))).toBe(1);

		const part0 = new TextEncoder().encode("HELLO-");
		const part1 = new TextEncoder().encode("WORLD!");
		const grant = await runEffect(
			hubInst.account.blobs.createGrant({
				accountId,
				expectedBytes: part0.byteLength + part1.byteLength,
				expectedParts: 2,
			}),
		);
		const p0Url = `https://api.hudson.example/v1/blobs/${grant.blobId}/parts/0`;
		const put0 = await runFetch(
			new Request(p0Url, {
				method: "PUT",
				headers: {
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("PUT", p0Url, accessToken),
				},
				body: part0,
			}),
		);
		expect(put0.status).toBe(204);

		const p1Url = `https://api.hudson.example/v1/blobs/${grant.blobId}/parts/1`;
		const put1 = await runFetch(
			new Request(p1Url, {
				method: "PUT",
				headers: {
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("PUT", p1Url, accessToken),
				},
				body: part1,
			}),
		);
		expect(put1.status).toBe(204);

		const blobUrl = `https://api.hudson.example/v1/blobs/${grant.blobId}`;
		const getRange = await runFetch(
			new Request(blobUrl, {
				method: "GET",
				headers: {
					range: "bytes=6-11",
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("GET", blobUrl, accessToken),
				},
			}),
		);
		expect(getRange.status).toBe(206);
		expect(getRange.headers.get("content-range")).toBe("bytes 6-11/12");
		expect(getRange.headers.get("etag")).toBeTruthy();
		expect(await getRange.text()).toBe("WORLD!");

		const badRange = await runFetch(
			new Request(blobUrl, {
				method: "GET",
				headers: {
					range: "bytes=99-120",
					authorization: `DPoP ${accessToken}`,
					dpop: await dpopFor("GET", blobUrl, accessToken),
				},
			}),
		);
		expect(badRange.status).toBe(416);

		const mediaBytes = new TextEncoder().encode("signed-channel-media-payload");
		const mediaHash = hexEncode(sha256(mediaBytes));
		await blobs.put(mediaObjectKey(accountId, mediaHash), mediaBytes);
		const mediaExpires = clock.nowMs + 120_000;
		const hookKey = env.HOOK_URL_KEY ?? "";
		const mediaTicket = base64UrlEncode(
			hmacSha256(
				new TextEncoder().encode(hookKey),
				canonicalBytes([CHANNEL_MEDIA_TICKET_DOMAIN, accountId, mediaHash, mediaExpires]),
			),
		);
		const mediaOk = await runFetch(
			new Request(
				`https://api.hudson.example/m/${mediaTicket}?account=${accountId}&hash=${mediaHash}&expires=${mediaExpires}`,
			),
		);
		expect(mediaOk.status).toBe(200);
		expect(mediaOk.headers.get("cache-control")).toBe("private, no-store");
		expect(await mediaOk.text()).toBe("signed-channel-media-payload");

		const mediaTampered = await runFetch(
			new Request(
				`https://api.hudson.example/m/${mediaTicket.startsWith("A") ? "B" : "A"}${mediaTicket.slice(1)}?account=${accountId}&hash=${mediaHash}&expires=${mediaExpires}`,
			),
		);
		expect(mediaTampered.status).toBe(403);

		clock.advance(121_000);
		const mediaExpired = await runFetch(
			new Request(
				`https://api.hudson.example/m/${mediaTicket}?account=${accountId}&hash=${mediaHash}&expires=${mediaExpires}`,
			),
		);
		expect(mediaExpired.status).toBe(403);

		const hookId = "hk_01J00000000000000000000009";
		const emailTok = createHookPublicToken(new TextEncoder().encode(hookKey), accountId, hookId);
		shardHandlers.set(shardBucketName("email-idx", "alerts"), async () =>
			Response.json({ accountId, hookId, maxBodyBytes: 64 }),
		);

		const makeEmailMsg = (to: string, bodyText: string) => {
			let rejectedWith: string | undefined;
			const bytes = new TextEncoder().encode(bodyText);
			const msg: CloudflareInboundEmailMessage = {
				from: "sender@example.com",
				to,
				headers: new Headers(),
				rawSize: bytes.byteLength,
				raw: new ReadableStream({
					start(c) {
						c.enqueue(bytes);
						c.close();
					},
				}),
				setReject(reason) {
					rejectedWith = reason;
				},
			};
			return { msg, getRejected: () => rejectedWith };
		};

		const unavailMsg = makeEmailMsg(`alerts+${emailTok}@mail.hudson.example`, "Hi");
		const { INBOUND_EMAIL_DOMAIN: _omittedDomain, ...envWithoutEmail } = env;
		await runEffect(handleControlEmail(unavailMsg.msg, envWithoutEmail));
		expect(unavailMsg.getRejected()).toBe(SMTP_REJECT_UNAVAILABLE);

		const unknownMsg = makeEmailMsg("nobody+bad@mail.hudson.example", "Hi");
		await runEffect(handleControlEmail(unknownMsg.msg, env));
		expect(unknownMsg.getRejected()).toBe(SMTP_REJECT_UNKNOWN);

		const oversizedMsg = makeEmailMsg(`alerts+${emailTok}@mail.hudson.example`, "X".repeat(200));
		await runEffect(handleControlEmail(oversizedMsg.msg, env));
		expect(oversizedMsg.getRejected()).toBe(SMTP_REJECT_OVERSIZED);

		const otlpNoBearer = await runFetch(
			new Request("https://api.hudson.example/h/tok123/otlp/v1/logs", {
				method: "POST",
				body: "{}",
			}),
		);
		expect(otlpNoBearer.status).toBe(401);

		const discRes = await runFetch(
			new Request("https://api.hudson.example/v1/passkeys/discover", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ discover: true }),
			}),
		);
		expect(discRes.status).toBe(200);
		const discBody = (await discRes.json()) as {
			readonly challenge: string;
			readonly rpId: string;
		};
		expect(discBody.rpId).toBe("api.hudson.example");
		expect(discBody.challenge.length).toBeGreaterThan(80);
	});

	test("3. Workerd edge purity: apps/control bundles cleanly for browser target with ZERO Node/Bun builtins", async () => {
		expect(defaultControlWorker).toBe(controlWorker);
		expect(defaultAppsSandbox).toBe(appsSandboxWorker);
		for (const entry of ["worker.ts", "apps-sandbox.ts"]) {
			const res = await Bun.build({
				entrypoints: [`${import.meta.dir}/../src/${entry}`],
				target: "browser",
				external: ["node:*", "bun:*"],
			});
			expect(res.success).toBe(true);
			const out = res.outputs[0];
			if (!out) throw new Error("Expected bundle output");
			const text = await out.text();
			const forbiddenBuiltins = [
				...text.matchAll(/(?:from|import|require\s*\()\s*["']((?:node:|bun:)[^"']+)["']/gu),
			].map((m) => m[1]);
			expect(forbiddenBuiltins).toEqual([]);
		}
	});

	test("4. Loop-1 E2E adversarial regressions: DPoP replay, live authority revocation, bare-DPoP restriction, keeper account isolation & DO wiring, passkey discovery, guest device-code, full pairing, /h & /ch ingress, APPS_ORIGIN fail-closed & trailing dots, If-Range", async () => {
		const clock = new TestClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubs = new Map<string, AccountHub>();
		const euHubs = new Map<string, AccountHub>();
		const keepers = new Map<string, SandboxKeeperObject>();
		const shards = new Map<string, IngestShardObject>();
		const gateways = new Map<string, ChannelGatewayObject>();
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const getHub = (map: Map<string, AccountHub>, name: string) => {
			let hub = map.get(name);
			if (!hub) {
				hub = new AccountHub(makeSqliteDO(name), {
					accountId: name,
					masterSecret: randomBytes(32),
					r2: blobs,
					webSocketPairFactory: makeInMemoryWebSocketPair,
				});
				map.set(name, hub);
			}
			return hub;
		};

		const getKeeper = (name: string) => {
			let k = keepers.get(name);
			if (!k) {
				k = new SandboxKeeperObject(makeSqliteDO(name).cfState, {
					KEEPER_KEY: "keeper-secret-at-least-32-bytes-long",
				});
				keepers.set(name, k);
			}
			return k;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: "hub-master-secret-at-least-32-bytes-long",
					HOOK_URL_KEY: "hook-and-media-signing-secret-at-least-32-bytes",
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const getGateway = (name: string) => {
			let g = gateways.get(name);
			if (!g) {
				g = new ChannelGatewayObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: "hub-master-secret-at-least-32-bytes-long",
					HOOK_URL_KEY: "hook-and-media-signing-secret-at-least-32-bytes",
					BLOBS: blobs,
				});
				gateways.set(name, g);
			}
			return g;
		};

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-signing-secret-at-least-32-bytes-long",
			HOOK_URL_KEY: "hook-and-media-signing-secret-at-least-32-bytes",
			PASSKEY_DISCOVERY_KEY: "passkey-discovery-secret-at-least-32-bytes",
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			CMD_POLL_OFFSETS_MS: [1],
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const hub = getHub(hubs, name);
					return {
						fetch: (req) =>
							Effect.runPromise(hub.handleFetch(req).pipe(Effect.provide(clock.layer()))),
					};
				},
				jurisdiction(region) {
					expect(region).toBe("eu");
					return {
						getByName(name) {
							const hub = getHub(euHubs, name);
							return {
								fetch: (req) =>
									Effect.runPromise(hub.handleFetch(req).pipe(Effect.provide(clock.layer()))),
							};
						},
					};
				},
			},
			KEEPER: {
				getByName(name) {
					const k = getKeeper(name);
					return { fetch: (req) => k.fetch(req) };
				},
			},
			SHARD: {
				getByName(name) {
					const s = getShard(name);
					return { fetch: (req) => s.fetch(req) };
				},
			},
			GATEWAY: {
				getByName(name) {
					const g = getGateway(name);
					return { fetch: (req) => g.fetch(req) };
				},
			},
		};
		const runFetch = (req: Request, customEnv: ControlWorkerEnv = env) =>
			Effect.runPromise(handleControlFetch(req, customEnv).pipe(Effect.provide(clock.layer())));

		const createAccount = async (adminId: string, jurisdiction?: "eu") => {
			const adminSig = p256Keygen();
			const adminKx = p256Keygen();
			const recoveryKey = p256Keygen();
			const recoveryKx = p256Keygen();
			const genesis = createGenesisEntry(
				{
					origin: "https://api.hudson.example",
					rpId: "api.hudson.example",
					device: {
						principalId: adminId,
						kind: "device",
						role: "admin",
						name: "Admin",
						sig: adminSig.jwk,
						kx: adminKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: ["admin"],
						notAfter: null,
						via: "genesis",
					},
					recovery: {
						sig: recoveryKey.jwk,
						kx: recoveryKx.jwk,
					},
				},
				adminSig.privateKey,
				nowSec,
			);
			const accountId = accountIdFromGenesis(genesis);
			const regRes = await runFetch(
				new Request(
					`https://api.hudson.example/v1/register${jurisdiction ? `?jurisdiction=${jurisdiction}` : ""}`,
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							entries: [genesis],
							...(jurisdiction ? { jurisdiction } : {}),
						}),
					},
				),
			);
			expect(regRes.status).toBe(201);
			const dpopFor = (
				sig: ReturnType<typeof p256Keygen>,
				method: string,
				url: string,
				accessToken?: string,
			) =>
				runEffect(
					createDpopProof(
						{
							request: { method, url },
							publicKey: sig.jwk,
							...(accessToken !== undefined ? { accessToken } : {}),
						},
						sig.privateKey,
					),
				);
			const issueToken = async (sig: ReturnType<typeof p256Keygen>, principalId: string) => {
				const url = `https://api.hudson.example/v1/token${jurisdiction ? `?jurisdiction=${jurisdiction}` : ""}`;
				const res = await runFetch(
					new Request(url, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: await dpopFor(sig, "POST", url),
						},
						body: JSON.stringify({ account: accountId, principal: principalId }),
					}),
				);
				expect(res.status).toBe(200);
				return ((await res.json()) as { readonly access_token: string }).access_token;
			};
			return { accountId, genesis, adminSig, adminKx, recoveryKey, dpopFor, issueToken };
		};

		const acctA = await createAccount("p_aaaaaaaaaaaaaaaaaaaa");
		const acctB = await createAccount("p_bbbbbbbbbbbbbbbbbbbb");
		const hubA = getHub(hubs, acctA.accountId);

		const hostSig = p256Keygen();
		const hostKx = p256Keygen();
		const hostPrinId = "p_hhhhhhhhhhhhhhhhhhhh";
		const hostId = hostIdFromSigningKey(hostSig.jwk);
		const member2Sig = p256Keygen();
		const member2Kx = p256Keygen();
		const member2Id = "p_mmmmmmmmmmmmmmmmmmmm";

		const addHostEntry = signMembershipEntry(
			createNextMembershipEntry(acctA.genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: {
					principalId: hostPrinId,
					kind: "host",
					role: "host",
					name: "Host",
					sig: hostSig.jwk,
					kx: hostKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["host"],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			acctA.adminSig.privateKey,
		);
		const addMember2Entry = signMembershipEntry(
			createNextMembershipEntry(addHostEntry, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: {
					principalId: member2Id,
					kind: "device",
					role: "admin",
					name: "Admin 2",
					sig: member2Sig.jwk,
					kx: member2Kx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: ["admin"],
					notAfter: null,
					via: "pairing",
				},
			}),
			acctA.adminSig.privateKey,
		);
		await runEffect(
			hubA.account.membership.appendEntries({
				accountId: acctA.accountId,
				entries: [addHostEntry, addMember2Entry],
			}),
		);

		const tokenA = await acctA.issueToken(acctA.adminSig, "p_aaaaaaaaaaaaaaaaaaaa");
		const tokenMember2 = await acctA.issueToken(member2Sig, member2Id);
		const tokenB = await acctB.issueToken(acctB.adminSig, "p_bbbbbbbbbbbbbbbbbbbb");

		const cmdUrl = "https://api.hudson.example/v1/cmd";
		const cmdProof = await acctA.dpopFor(acctA.adminSig, "POST", cmdUrl, tokenA);
		expect(
			(
				await runFetch(
					new Request(cmdUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: cmdProof,
						},
						body: JSON.stringify({
							host: hostId,
							requestId: "replay-cmd-1",
							sealed: base64UrlEncode(randomBytes(32)),
						}),
					}),
				)
			).status,
		).toBe(202);
		const cmdReplayRes = await runFetch(
			new Request(cmdUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${tokenA}`,
					dpop: cmdProof,
				},
				body: JSON.stringify({
					host: hostId,
					requestId: "replay-cmd-2",
					sealed: base64UrlEncode(randomBytes(32)),
				}),
			}),
		);
		expect(cmdReplayRes.status).toBe(401);
		expect(((await cmdReplayRes.json()) as { readonly error: string }).error).toBe("dpop_replay");

		const recoveryKid = jwkThumbprint(acctA.recoveryKey.jwk);
		const prinWrapUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/key-wraps/1/p_aaaaaaaaaaaaaaaaaaaa`;
		expect(
			(
				await runFetch(
					new Request(prinWrapUrl, {
						method: "PUT",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "PUT", prinWrapUrl, tokenA),
						},
						body: JSON.stringify({ kind: "principal", wrapped: base64UrlEncode(randomBytes(32)) }),
					}),
				)
			).status,
		).toBe(200);
		const recWrapPutUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/key-wraps/1/${recoveryKid}`;
		expect(
			(
				await runFetch(
					new Request(recWrapPutUrl, {
						method: "PUT",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "PUT", recWrapPutUrl, tokenA),
						},
						body: JSON.stringify({ kind: "recovery", wrapped: base64UrlEncode(randomBytes(32)) }),
					}),
				)
			).status,
		).toBe(200);

		const logUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/log`;
		const recLogProof = await acctA.dpopFor(acctA.recoveryKey, "GET", logUrl);
		expect((await runFetch(new Request(logUrl, { headers: { dpop: recLogProof } }))).status).toBe(
			200,
		);
		expect((await runFetch(new Request(logUrl, { headers: { dpop: recLogProof } }))).status).toBe(
			401,
		);

		const recWrapGetUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/recovery-wrap`;
		expect(
			(
				await runFetch(
					new Request(recWrapGetUrl, {
						headers: { dpop: await acctA.dpopFor(acctA.recoveryKey, "GET", recWrapGetUrl) },
					}),
				)
			).status,
		).toBe(200);
		expect(
			(
				await runFetch(
					new Request(prinWrapUrl, {
						headers: { dpop: await acctA.dpopFor(acctA.recoveryKey, "GET", prinWrapUrl) },
					}),
				)
			).status,
		).toBe(403);
		expect(
			(
				await runFetch(
					new Request(logUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: await acctA.dpopFor(acctA.recoveryKey, "POST", logUrl),
						},
						body: JSON.stringify({ entries: [] }),
					}),
				)
			).status,
		).toBe(403);

		const revokeMember2 = signMembershipEntry(
			createNextMembershipEntry(addMember2Entry, {
				ts: nowSec + 4,
				op: "revoke_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: { principalId: member2Id, reason: "lost" },
			}),
			acctA.adminSig.privateKey,
		);
		await runEffect(
			hubA.account.membership.appendEntries({
				accountId: acctA.accountId,
				entries: [revokeMember2],
			}),
		);
		for (const [method, url, body] of [
			["POST", "https://api.hudson.example/v1/device-codes/enable", { enabled: true }],
			["PUT", prinWrapUrl, { wrapped: base64UrlEncode(randomBytes(24)) }],
			["POST", "https://api.hudson.example/v1/pairings", { kind: "device" }],
			["POST", logUrl, { entries: [] }],
		] as const) {
			const res = await runFetch(
				new Request(url, {
					method,
					headers: {
						"content-type": "application/json",
						authorization: `DPoP ${tokenMember2}`,
						dpop: await acctA.dpopFor(member2Sig, method, url, tokenMember2),
					},
					body: JSON.stringify(body),
				}),
			);
			expect(res.status).toBe(403);
		}

		const { KEEPER: _omittedKeeper, ...envWithoutKeeper } = env;
		const keeperArmUrl = `https://api.hudson.example/v1/keeper/${acctA.accountId}:sbx_1/arm`;
		const noKeeperRes = await runFetch(
			new Request(keeperArmUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", keeperArmUrl, tokenA),
				},
				body: JSON.stringify({}),
			}),
			envWithoutKeeper,
		);
		expect(noKeeperRes.status).toBe(503);

		const sampleKeeperState: KeeperMachineState = {
			accountId: acctA.accountId,
			sandboxId: "sbx_1",
			hostId,
			keeperId: `${acctA.accountId}:sbx_1`,
			provider: "fly",
			keptBy: "self",
			sessionStore: "disk",
			pauseWhileLimited: true,
			handle: null,
			epoch: 1,
			generation: 1,
			state: "running",
			substate: "idle",
			recipe: {
				stopped: "resume",
				missing: "checkpoint",
				spec: {
					image: { kind: "oci", ref: "ghcr.io/hudson/sandbox:v1" },
					cpu: 2,
					memoryMb: 4096,
					diskGb: 20,
					region: "iad",
					labels: {
						accountId: acctA.accountId,
						sandboxId: "sbx_1",
						epoch: 1,
						purpose: "thread",
					},
					egress: { mode: "full" },
					lease: { ttlMs: 3_600_000, onExpiry: "pause" },
				},
			},
			grantSealed: {
				enc: base64UrlEncode(randomBytes(65)),
				sealed: base64UrlEncode(randomBytes(48)),
			},
			sessionStartedAtMs: clock.nowMs,
			maxSessionMs: null,
			lastBeatAtMs: clock.nowMs,
			lastCheckpoint: null,
			lastRelayExportAtMs: null,
			turnoverNotified85ForEpoch: null,
			nextAppointment: null,
			providerLast: null,
			budget: {
				currency: "USD",
				budgetMinor: 5000,
				spentMinor: 0,
				alerted80AtMs: null,
				paused100AtMs: null,
			},
			releaseAuthorizedAtMs: null,
			lossGap: null,
			receipts: {},
		};
		const armRes = await runFetch(
			new Request(keeperArmUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", keeperArmUrl, tokenA),
				},
				body: JSON.stringify({ state: sampleKeeperState }),
			}),
		);
		expect(armRes.status).toBe(200);

		const keeperStatusUrl = `https://api.hudson.example/v1/keeper/${acctA.accountId}:sbx_1/status`;
		expect(
			(
				await runFetch(
					new Request(keeperStatusUrl, {
						method: "GET",
						headers: {
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "GET", keeperStatusUrl, tokenA),
						},
					}),
				)
			).status,
		).toBe(200);
		const crossAccountKeeper = await runFetch(
			new Request(keeperStatusUrl, {
				method: "GET",
				headers: {
					authorization: `DPoP ${tokenB}`,
					dpop: await acctB.dpopFor(acctB.adminSig, "GET", keeperStatusUrl, tokenB),
				},
			}),
		);
		expect(crossAccountKeeper.status).toBe(403);

		const euAcct = await createAccount("p_eeeeeeeeeeeeeeeeeeee", "eu");
		const euHub = getHub(euHubs, euAcct.accountId);
		const pkKey = p256Keygen();
		const pkCredId = "cred_eu_passkey_1";
		const addPasskeyEntry = signMembershipEntry(
			createNextMembershipEntry(euAcct.genesis, {
				ts: nowSec + 1,
				op: "passkey_grant",
				signer: { type: "device", kid: jwkThumbprint(euAcct.adminSig.jwk) },
				body: {
					action: "enroll",
					credId: pkCredId,
					rpId: "api.hudson.example",
					publicKey: pkKey.jwk,
					transports: ["internal"],
				},
			}),
			euAcct.adminSig.privateKey,
		);
		await runEffect(
			euHub.account.membership.appendEntries({
				accountId: euAcct.accountId,
				entries: [addPasskeyEntry],
			}),
		);
		const discOptsRes = await runFetch(
			new Request("https://api.hudson.example/v1/passkeys/discover", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ discover: true }),
			}),
		);
		expect(discOptsRes.status).toBe(200);
		const { challenge: pkChallenge } = (await discOptsRes.json()) as { readonly challenge: string };
		const authData = new Uint8Array(37);
		authData.set(sha256(new TextEncoder().encode("api.hudson.example")), 0);
		authData[32] = 0x05;
		new DataView(authData.buffer).setUint32(33, 1, false);
		const clientDataBytes = new TextEncoder().encode(
			JSON.stringify({
				type: "webauthn.get",
				challenge: pkChallenge,
				origin: "https://api.hudson.example",
			}),
		);
		const pkSigDer = signatureToDer(
			p256Sign(pkKey.privateKey, concatBytes(authData, sha256(clientDataBytes))),
		);
		const pkVerifyRes = await runFetch(
			new Request("https://api.hudson.example/v1/passkeys/discover?jurisdiction=eu", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					discover: true,
					challenge: pkChallenge,
					credId: pkCredId,
					assertion: {
						id: pkCredId,
						response: {
							authenticatorData: base64UrlEncode(authData),
							clientDataJSON: base64UrlEncode(clientDataBytes),
							signature: base64UrlEncode(pkSigDer),
							userHandle: base64UrlEncode(new TextEncoder().encode(euAcct.accountId)),
						},
					},
				}),
			}),
		);
		expect(pkVerifyRes.status).toBe(200);
		expect(((await pkVerifyRes.json()) as { readonly verified: boolean }).verified).toBe(true);

		const dcEnableUrl = "https://api.hudson.example/v1/device-codes/enable";
		expect(
			(
				await runFetch(
					new Request(dcEnableUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "POST", dcEnableUrl, tokenA),
						},
						body: JSON.stringify({ enabled: true }),
					}),
				)
			).status,
		).toBe(200);

		const guestDcSig = p256Keygen();
		const guestDcKx = p256Keygen();
		const guestDcNx = base64UrlEncode(randomBytes(32));
		const dcCreateUrl = "https://api.hudson.example/v1/device-codes";
		const dcCreatedRes = await runFetch(
			new Request(dcCreateUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					dpop: await acctA.dpopFor(guestDcSig, "POST", dcCreateUrl),
				},
				body: JSON.stringify({
					account: acctA.accountId,
					sig: guestDcSig.jwk,
					kx: guestDcKx.jwk,
					nx: guestDcNx,
				}),
			}),
		);
		expect(dcCreatedRes.status).toBe(201);
		const dcCreated = (await dcCreatedRes.json()) as {
			readonly attemptId: string;
			readonly userCode: string;
		};

		const dcPollUrl = `https://api.hudson.example/v1/device-codes/${dcCreated.attemptId}?account=${acctA.accountId}`;
		expect(
			(
				await runFetch(
					new Request(dcPollUrl, {
						method: "GET",
						headers: { dpop: await acctA.dpopFor(guestDcSig, "GET", dcPollUrl) },
					}),
				)
			).status,
		).toBe(202);

		const dcInspectUrl = `https://api.hudson.example/v1/device-codes/${dcCreated.attemptId}/inspect`;
		expect(
			(
				await runFetch(
					new Request(dcInspectUrl, {
						method: "GET",
						headers: {
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "GET", dcInspectUrl, tokenA),
						},
					}),
				)
			).status,
		).toBe(200);

		const dcConfirmUrl = `https://api.hudson.example/v1/device-codes/${dcCreated.attemptId}/confirm`;
		expect(
			(
				await runFetch(
					new Request(dcConfirmUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "POST", dcConfirmUrl, tokenA),
						},
						body: JSON.stringify({ code: dcCreated.userCode }),
					}),
				)
			).status,
		).toBe(200);

		const dcAdmissionEntry = signMembershipEntry(
			createNextMembershipEntry(revokeMember2, {
				ts: nowSec + 5,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: {
					principalId: "p_eeeeeeeeeeeeeeeeeeee",
					kind: "device",
					role: "member",
					name: "Guest CLI",
					sig: guestDcSig.jwk,
					kx: guestDcKx.jwk,
					nx: guestDcNx,
					capabilities: ["member"],
					notAfter: null,
					via: "device_code",
				},
			}),
			acctA.adminSig.privateKey,
		);
		const dcApproveUrl = `https://api.hudson.example/v1/device-codes/${dcCreated.attemptId}/approve`;
		expect(
			(
				await runFetch(
					new Request(dcApproveUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "POST", dcApproveUrl, tokenA),
						},
						body: JSON.stringify({ entry: dcAdmissionEntry }),
					}),
				)
			).status,
		).toBe(200);

		const dcApprovedPoll = await runFetch(
			new Request(dcPollUrl, {
				method: "GET",
				headers: { dpop: await acctA.dpopFor(guestDcSig, "GET", dcPollUrl) },
			}),
		);
		expect(dcApprovedPoll.status).toBe(200);
		expect(((await dcApprovedPoll.json()) as { readonly state: string }).state).toBe("approved");

		const pairUrl = "https://api.hudson.example/v1/pairings";
		const openPairRes = await runFetch(
			new Request(pairUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", pairUrl, tokenA),
				},
				body: JSON.stringify({ kind: "device" }),
			}),
		);
		expect(openPairRes.status).toBe(201);
		const openedPair = (await openPairRes.json()) as { readonly pairingId: string };
		const guestPairSig = p256Keygen();
		const guestPairKx = p256Keygen();
		const guestPairNx = base64UrlEncode(randomBytes(32));

		const commitRes = await runFetch(
			new Request(
				`https://api.hudson.example/v1/pairings/${openedPair.pairingId}/commit?account=${acctA.accountId}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						commitment: base64UrlEncode(randomBytes(32)),
						mac: base64UrlEncode(randomBytes(32)),
					}),
				},
			),
		);
		expect(commitRes.status).toBe(200);

		const revealRes = await runFetch(
			new Request(
				`https://api.hudson.example/v1/pairings/${openedPair.pairingId}/reveal?account=${acctA.accountId}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						sigJwk: guestPairSig.jwk,
						kxJwk: guestPairKx.jwk,
						nx: guestPairNx,
						platform: "ios",
					}),
				},
			),
		);
		expect(revealRes.status).toBe(200);
		const { receiptToken } = (await revealRes.json()) as { readonly receiptToken: string };
		expect(receiptToken).toBeTruthy();

		const confirmPairUrl = `https://api.hudson.example/v1/pairings/${openedPair.pairingId}/confirm`;
		expect(
			(
				await runFetch(
					new Request(confirmPairUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "POST", confirmPairUrl, tokenA),
						},
						body: JSON.stringify({ requestId: "pair-confirm-1", matched: true }),
					}),
				)
			).status,
		).toBe(200);

		const pairAdmissionEntry = signMembershipEntry(
			createNextMembershipEntry(dcAdmissionEntry, {
				ts: nowSec + 9,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: {
					principalId: "p_ffffffffffffffffffff",
					kind: "device",
					role: "member",
					name: "Paired Phone",
					sig: guestPairSig.jwk,
					kx: guestPairKx.jwk,
					nx: guestPairNx,
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			acctA.adminSig.privateKey,
		);
		await runEffect(
			hubA.account.membership.appendEntries({
				accountId: acctA.accountId,
				entries: [pairAdmissionEntry],
			}),
		);

		const welcomePairUrl = `https://api.hudson.example/v1/pairings/${openedPair.pairingId}/welcome`;
		expect(
			(
				await runFetch(
					new Request(welcomePairUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "POST", welcomePairUrl, tokenA),
						},
						body: JSON.stringify({
							admittedSeq: pairAdmissionEntry.seq,
							expectedSigJwk: guestPairSig.jwk,
							expectedKxJwk: guestPairKx.jwk,
							expectedPlatform: "ios",
							sealedWelcome: base64UrlEncode(randomBytes(48)),
						}),
					}),
				)
			).status,
		).toBe(200);

		const guestPollPair = await runFetch(
			new Request(
				`https://api.hudson.example/v1/pairings/${openedPair.pairingId}?account=${acctA.accountId}`,
				{
					method: "GET",
					headers: { "pairing-receipt": receiptToken },
				},
			),
		);
		expect(guestPollPair.status).toBe(200);
		expect(((await guestPollPair.json()) as { readonly state: string }).state).toBe("welcomed");

		const pairToCancelRes = await runFetch(
			new Request(pairUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", pairUrl, tokenA),
				},
				body: JSON.stringify({ kind: "device" }),
			}),
		);
		const pairToCancel = (await pairToCancelRes.json()) as { readonly pairingId: string };
		const cancelUrl = `https://api.hudson.example/v1/pairings/${pairToCancel.pairingId}/cancel`;
		const cancelRes = await runFetch(
			new Request(cancelUrl, {
				method: "POST",
				headers: {
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", cancelUrl, tokenA),
				},
			}),
		);
		expect(cancelRes.status).toBe(200);
		expect(((await cancelRes.json()) as { readonly state: string }).state).toBe("cancelled");

		const hookToken = createHookPublicToken(
			new TextEncoder().encode(env.HOOK_URL_KEY ?? ""),
			acctA.accountId,
			"hk_01J00000000000000000000011",
		);
		await runEffect(
			hubA.account.eventIntake.registerHook({
				hookId: "hk_01J00000000000000000000011",
				sourceId: "src_01J00000000000000000000011",
				targetId: "account",
				hostId,
				provider: "token",
				verificationMode: "host",
				token: hookToken,
			}),
		);
		const hookDigest = hookTokenDigest(hookToken);
		await getShard(shardBucketName("hook-idx", hookDigest)).fetch(
			new Request(`https://shard.internal/__hudson/hook-route-digest/${hookDigest}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					accountId: acctA.accountId,
					hookId: "hk_01J00000000000000000000011",
				}),
			}),
		);
		const hookPostRes = await runFetch(
			new Request(`https://api.hudson.example/h/${hookToken}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ event: "deploy.done" }),
			}),
		);
		expect(hookPostRes.status).toBe(202);
		const otlpHookToken = createHookPublicToken(
			new TextEncoder().encode(env.HOOK_URL_KEY ?? ""),
			acctA.accountId,
			"hk_01J00000000000000000000012",
		);
		await runEffect(
			hubA.account.eventIntake.registerHook({
				hookId: "hk_01J00000000000000000000012",
				sourceId: "src_01J00000000000000000000012",
				targetId: "account",
				hostId,
				provider: "otlp",
				sourceKind: "otlp",
				config: { secret: "otlp-secret" },
				token: otlpHookToken,
			}),
		);
		const otlpHookDigest = hookTokenDigest(otlpHookToken);
		await getShard(shardBucketName("hook-idx", otlpHookDigest)).fetch(
			new Request(`https://shard.internal/__hudson/hook-route-digest/${otlpHookDigest}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					accountId: acctA.accountId,
					hookId: "hk_01J00000000000000000000012",
					source: "otlp",
				}),
			}),
		);
		const otlpPostRes = await runFetch(
			new Request(`https://api.hudson.example/h/${otlpHookToken}/v1/logs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer otlp-secret",
				},
				body: JSON.stringify({ resourceLogs: [] }),
			}),
		);
		expect(otlpPostRes.status).toBe(202);

		const bindingId = "bnd_e2e_webhook_1";
		await getShard(shardBucketName("binding-idx", bindingId)).fetch(
			new Request(`https://shard.internal/__hudson/channel-binding-route/${bindingId}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ accountId: acctA.accountId, jurisdiction: "default" }),
			}),
		);
		const gwObj = getGateway(bindingId);
		const gw = await gwObj.getGateway();
		const adminAuthority = await runEffect(
			hubA.account.auth.resolveLiveAuthority({
				accountId: acctA.accountId,
				principalId: "p_aaaaaaaaaaaaaaaaaaaa",
				thumbprint: jwkThumbprint(acctA.adminSig.jwk),
			}),
		);
		await runEffect(
			gw.registerBindingAsOwner({
				actor: adminAuthority,
				input: {
					bindingId,
					platform: "telegram",
					runtime: "gateway",
					generation: 1,
					credentials: { botToken: "tok", ownerAllowList: "owner-1" },
					strangerPolicy: "ignore",
				},
				acquireAdapter: (binding) =>
					Effect.succeed({
						platform: binding.platform,
						bindingId: binding.bindingId,
						generation: binding.generation,
						profile: binding.profile,
						receive: () =>
							Effect.succeed({
								kind: "messages" as const,
								messages: [],
							}),
						perform: () =>
							Effect.succeed({
								kind: "sent" as const,
								ids: ["ext_1"],
							}),
						reconcile: () => Effect.succeed({ kind: "unknown" as const }),
					}),
			}),
		);
		const chWebhookRes = await runFetch(
			new Request(`https://api.hudson.example/ch/${bindingId}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ update_id: 1 }),
			}),
		);
		expect(chWebhookRes.status).toBe(200);
		expect(((await chWebhookRes.json()) as { readonly accepted: boolean }).accepted).toBe(true);

		const misconfiguredEnv: ControlWorkerEnv = {
			...env,
			APPS_ORIGIN: "https://apps.hudson.example",
		};
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/version", {
						headers: { origin: "https://apps.hudson.example" },
					}),
					misconfiguredEnv,
				)
			).status,
		).toBe(403);
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/version", {
						headers: { origin: "https://apps.hudson.example." },
					}),
					misconfiguredEnv,
				)
			).status,
		).toBe(403);
		expect(
			(await runFetch(new Request("https://apps.hudson.example./v1/version"), misconfiguredEnv))
				.status,
		).toBe(403);
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/version", {
						headers: { origin: "https://hudson-sandbox.net." },
					}),
				)
			).status,
		).toBe(403);

		const payloadBytes = new TextEncoder().encode("HELLO-WORLD!");
		const blobGrant = await runEffect(
			hubA.account.blobs.createGrant({
				accountId: acctA.accountId,
				expectedBytes: payloadBytes.byteLength,
				expectedParts: 1,
			}),
		);
		const putBlobUrl = `https://api.hudson.example/v1/blobs/${blobGrant.blobId}/parts/0`;
		expect(
			(
				await runFetch(
					new Request(putBlobUrl, {
						method: "PUT",
						headers: {
							authorization: `DPoP ${tokenA}`,
							dpop: await acctA.dpopFor(acctA.adminSig, "PUT", putBlobUrl, tokenA),
						},
						body: payloadBytes,
					}),
				)
			).status,
		).toBe(204);

		const getBlobUrl = `https://api.hudson.example/v1/blobs/${blobGrant.blobId}`;
		const fullHead = await blobs.head(blobGrant.r2Key);
		if (!fullHead) throw new Error("Expected blob in R2");
		const matchingIfRange = await runFetch(
			new Request(getBlobUrl, {
				method: "GET",
				headers: {
					range: "bytes=6-11",
					"if-range": fullHead.httpEtag,
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "GET", getBlobUrl, tokenA),
				},
			}),
		);
		expect(matchingIfRange.status).toBe(206);
		expect(await matchingIfRange.text()).toBe("WORLD!");

		const mismatchIfRange = await runFetch(
			new Request(getBlobUrl, {
				method: "GET",
				headers: {
					range: "bytes=6-11",
					"if-range": '"stale-etag-mismatch"',
					authorization: `DPoP ${tokenA}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "GET", getBlobUrl, tokenA),
				},
			}),
		);
		expect(mismatchIfRange.status).toBe(200);
		expect(mismatchIfRange.headers.get("content-range")).toBeNull();
		expect(await mismatchIfRange.text()).toBe("HELLO-WORLD!");

		const doObj = new AccountHubObject(makeSqliteDO(acctA.accountId).cfState, {
			HUB_MASTER_KEY: "hub-master-secret-at-least-32-bytes-long",
			TICKET_KEY: env.TICKET_KEY,
			...(env.HOOK_URL_KEY !== undefined ? { HOOK_URL_KEY: env.HOOK_URL_KEY } : {}),
			BLOBS: blobs,
			WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
		});
		const doUnknown = await doObj.fetch(new Request("https://hub.internal/v1/unknown"));
		expect(doUnknown.status).toBe(404);
	});

	test("5. Loop-2 E2E adversarial regressions: P0-3 keeper live authority & revocation/replay, P1-1 EU jurisdiction full lifecycle, P1-2 OTLP bearer verification, P1-3 auto hook shard sync + real ChannelGatewayObject & bindings, P1-4 wrangler config, P2-1..P2-5", async () => {
		const clock = new TestClock(1_760_000_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubMasterKey = "hub-master-secret-at-least-32-bytes-long";
		const hookUrlKey = "hook-and-media-signing-secret-at-least-32-bytes";
		const keeperKey = "keeper-secret-at-least-32-bytes-long";
		const defaultHubs = new Map<string, AccountHubObject>();
		const euHubs = new Map<string, AccountHubObject>();
		const keepers = new Map<string, SandboxKeeperObject>();
		const shards = new Map<string, IngestShardObject>();
		const gatewayStates = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const gateways = new Map<string, ChannelGatewayObject>();
		const keeperHits = new Map<string, number>();

		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const getHubObj = (map: Map<string, AccountHubObject>, name: string): AccountHubObject => {
			let obj = map.get(name);
			if (!obj) {
				obj = new AccountHubObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
					WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
				});
				map.set(name, obj);
			}
			return obj;
		};

		const getKeeper = (name: string) => {
			let k = keepers.get(name);
			if (!k) {
				k = new SandboxKeeperObject(makeSqliteDO(name).cfState, {
					KEEPER_KEY: keeperKey,
				});
				keepers.set(name, k);
			}
			return k;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const getGateway = (name: string) => {
			let g = gateways.get(name);
			if (!g) {
				let st = gatewayStates.get(name);
				if (!st) {
					st = makeSqliteDO(name);
					gatewayStates.set(name, st);
				}
				g = new ChannelGatewayObject(st.cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				gateways.set(name, g);
			}
			return g;
		};

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			HUB_MASTER_KEY: hubMasterKey,
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-signing-secret-at-least-32-bytes-long",
			HOOK_URL_KEY: hookUrlKey,
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			CMD_POLL_OFFSETS_MS: [1],
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const obj = getHubObj(defaultHubs, name);
					return {
						fetch: (req) => {
							if (!obj.hub) return obj.fetch(req);
							return runEffect(obj.hub.handleFetch(req));
						},
					};
				},
				jurisdiction(region) {
					expect(region).toBe("eu");
					return {
						getByName(name) {
							const obj = getHubObj(euHubs, name);
							return {
								fetch: (req) => {
									if (!obj.hub) return obj.fetch(req);
									return runEffect(obj.hub.handleFetch(req));
								},
							};
						},
					};
				},
			},
			KEEPER: {
				getByName(name) {
					return {
						fetch: (req) => {
							keeperHits.set(name, (keeperHits.get(name) ?? 0) + 1);
							return getKeeper(name).fetch(req);
						},
					};
				},
			},
			SHARD: {
				getByName(name) {
					return { fetch: (req) => getShard(name).fetch(req) };
				},
			},
			GATEWAY: {
				getByName(name) {
					return { fetch: (req) => getGateway(name).fetch(req) };
				},
			},
		};

		const runFetch = (req: Request, customEnv: ControlWorkerEnv = env) =>
			runEffect(handleControlFetch(req, customEnv));

		const dpopFor = (
			keyPair: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
			accessToken?: string,
		) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: keyPair.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					keyPair.privateKey,
				),
			);

		const createAccount = async (jurisdiction?: "eu") => {
			const adminSig = p256Keygen();
			const adminKx = p256Keygen();
			const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
			const genesis = createGenesisEntry(
				{
					device: {
						principalId: adminId,
						kind: "device",
						role: "admin",
						name: "Admin",
						sig: adminSig.jwk,
						kx: adminKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "genesis",
					},
					origin: "https://api.hudson.example",
					rpId: "api.hudson.example",
				},
				adminSig.privateKey,
				nowSec,
			);
			const accountId = accountIdFromGenesis(genesis);
			const regUrl =
				jurisdiction === "eu"
					? "https://api.hudson.example/v1/register?jurisdiction=eu"
					: "https://api.hudson.example/v1/register";
			const regRes = await runFetch(
				new Request(regUrl, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ entries: [genesis] }),
				}),
			);
			expect(regRes.status).toBe(201);

			const hostSig = p256Keygen();
			const hostKx = p256Keygen();
			const hostId = hostIdFromSigningKey(hostSig.jwk);
			const hostPrincipalId = "p_bbbbbbbbbbbbbbbbbbbb";
			const addHost = signMembershipEntry(
				createNextMembershipEntry(genesis, {
					ts: nowSec + 1,
					op: "add_principal",
					signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
					body: {
						principalId: hostPrincipalId,
						kind: "host",
						role: "host",
						name: "Workstation",
						sig: hostSig.jwk,
						kx: hostKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "pairing",
						hostId,
					},
				}),
				adminSig.privateKey,
			);
			const hubObj = (jurisdiction === "eu" ? euHubs : defaultHubs).get(accountId);
			if (!hubObj?.hub) throw new Error("Expected AccountHubObject");
			await runEffect(
				hubObj.hub.account.membership.appendEntries({ accountId, entries: [addHost] }),
			);

			const tokenUrl =
				jurisdiction === "eu"
					? "https://api.hudson.example/v1/token?jurisdiction=eu"
					: "https://api.hudson.example/v1/token";
			const tokRes = await runFetch(
				new Request(tokenUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						dpop: await dpopFor(adminSig, "POST", tokenUrl),
					},
					body: JSON.stringify({ account: accountId, principal: adminId }),
				}),
			);
			expect(tokRes.status).toBe(200);
			const token = ((await tokRes.json()) as { readonly access_token: string }).access_token;
			return { accountId, adminSig, adminId, hostId, hostSig, hostKx, addHost, hubObj, token };
		};

		const acctA = await createAccount();
		const acctB = await createAccount();
		const hubA = acctA.hubObj.hub;
		if (!hubA) throw new Error("Expected hubA");

		const m2Sig = p256Keygen();
		const m2Kx = p256Keygen();
		const m2Id = "p_cccccccccccccccccccc";
		const addM2 = signMembershipEntry(
			createNextMembershipEntry(acctA.addHost, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: {
					principalId: m2Id,
					kind: "device",
					role: "admin",
					name: "Second Admin Device",
					sig: m2Sig.jwk,
					kx: m2Kx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			acctA.adminSig.privateKey,
		);
		await runEffect(
			hubA.account.membership.appendEntries({
				accountId: acctA.accountId,
				entries: [addM2],
			}),
		);
		const m2TokRes = await runFetch(
			new Request("https://api.hudson.example/v1/token", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					dpop: await dpopFor(m2Sig, "POST", "https://api.hudson.example/v1/token"),
				},
				body: JSON.stringify({ account: acctA.accountId, principal: m2Id }),
			}),
		);
		expect(m2TokRes.status).toBe(200);
		const m2Token = ((await m2TokRes.json()) as { readonly access_token: string }).access_token;

		const makeKeeperState = (
			accountId: string,
			hostId: string,
			sbx: string,
		): KeeperMachineState => ({
			accountId,
			sandboxId: sbx,
			hostId,
			keeperId: `${accountId}:${sbx}`,
			provider: "fly",
			keptBy: "self",
			sessionStore: "disk",
			pauseWhileLimited: true,
			handle: null,
			epoch: 1,
			generation: 1,
			state: "running",
			substate: "idle",
			recipe: {
				stopped: "resume",
				missing: "checkpoint",
				spec: {
					image: { kind: "oci", ref: "ghcr.io/hudson/sandbox:v1" },
					cpu: 2,
					memoryMb: 4096,
					diskGb: 20,
					region: "iad",
					labels: { accountId, sandboxId: sbx, epoch: 1, purpose: "thread" },
					egress: { mode: "full" },
					lease: { ttlMs: 3_600_000, onExpiry: "pause" },
				},
			},
			grantSealed: {
				enc: base64UrlEncode(randomBytes(65)),
				sealed: base64UrlEncode(randomBytes(48)),
			},
			sessionStartedAtMs: clock.nowMs,
			maxSessionMs: null,
			lastBeatAtMs: clock.nowMs,
			lastCheckpoint: null,
			lastRelayExportAtMs: null,
			turnoverNotified85ForEpoch: null,
			nextAppointment: null,
			providerLast: null,
			budget: {
				currency: "USD",
				budgetMinor: 5000,
				spentMinor: 0,
				alerted80AtMs: null,
				paused100AtMs: null,
			},
			releaseAuthorizedAtMs: null,
			lossGap: null,
			receipts: {},
		});

		const armUrlA = `https://api.hudson.example/v1/keeper/${acctA.accountId}:sbx_1/arm`;
		expect(
			(
				await runFetch(
					new Request(armUrlA, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${acctA.token}`,
							dpop: await dpopFor(acctA.adminSig, "POST", armUrlA, acctA.token),
						},
						body: JSON.stringify({
							state: makeKeeperState(acctA.accountId, acctA.hostId, "sbx_1"),
						}),
					}),
				)
			).status,
		).toBe(200);

		const statusUrlA1 = `https://api.hudson.example/v1/keeper/${acctA.accountId}:sbx_1/status`;
		const statusUrlA2 = `https://api.hudson.example/v1/accounts/${acctA.accountId}/keepers/sbx_1/status`;
		const statusProofM2 = await dpopFor(m2Sig, "GET", statusUrlA1, m2Token);
		expect(
			(
				await runFetch(
					new Request(statusUrlA1, {
						headers: { authorization: `DPoP ${m2Token}`, dpop: statusProofM2 },
					}),
				)
			).status,
		).toBe(200);

		const hitsBeforeReplay = keeperHits.get(`${acctA.accountId}:sbx_1`) ?? 0;
		const replayedStatus = await runFetch(
			new Request(statusUrlA1, {
				headers: { authorization: `DPoP ${m2Token}`, dpop: statusProofM2 },
			}),
		);
		expect(replayedStatus.status).toBe(401);
		expect(((await replayedStatus.json()) as { readonly error: string }).error).toBe("dpop_replay");
		expect(keeperHits.get(`${acctA.accountId}:sbx_1`)).toBe(hitsBeforeReplay);

		const crossKeeperHitsBefore = keeperHits.get(`${acctA.accountId}:sbx_1`) ?? 0;
		const crossRes = await runFetch(
			new Request(statusUrlA1, {
				headers: {
					authorization: `DPoP ${acctB.token}`,
					dpop: await dpopFor(acctB.adminSig, "GET", statusUrlA1, acctB.token),
				},
			}),
		);
		expect(crossRes.status).toBe(403);
		expect(keeperHits.get(`${acctA.accountId}:sbx_1`)).toBe(crossKeeperHitsBefore);

		const revokeM2 = signMembershipEntry(
			createNextMembershipEntry(addM2, {
				ts: nowSec + 3,
				op: "revoke_principal",
				signer: { type: "device", kid: jwkThumbprint(acctA.adminSig.jwk) },
				body: { principalId: m2Id, reason: "stolen" },
			}),
			acctA.adminSig.privateKey,
		);
		await runEffect(
			hubA.account.membership.appendEntries({
				accountId: acctA.accountId,
				entries: [revokeM2],
			}),
		);

		const hitsBeforeRevoked = keeperHits.get(`${acctA.accountId}:sbx_1`) ?? 0;
		for (const [method, url, body] of [
			["GET", statusUrlA1, undefined],
			["GET", statusUrlA2, undefined],
			[
				"POST",
				`https://api.hudson.example/v1/keeper/${acctA.accountId}:sbx_1/disarm`,
				{ op: { kind: "disarm", actor: m2Id, nowMs: clock.nowMs } },
			],
			[
				"POST",
				`https://api.hudson.example/v1/accounts/${acctA.accountId}/keepers/sbx_1/disarm`,
				{ op: { kind: "disarm", actor: m2Id, nowMs: clock.nowMs } },
			],
		] as const) {
			const res = await runFetch(
				new Request(url, {
					method,
					headers: {
						...(body !== undefined ? { "content-type": "application/json" } : {}),
						authorization: `DPoP ${m2Token}`,
						dpop: await dpopFor(m2Sig, method, url, m2Token),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				}),
			);
			expect(res.status).toBe(403);
			expect(((await res.json()) as { readonly error: string }).error).toBe("revoked");
		}
		expect(keeperHits.get(`${acctA.accountId}:sbx_1`)).toBe(hitsBeforeRevoked);

		const euAcct = await createAccount("eu");
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);
		expect(euHubs.has(euAcct.accountId)).toBe(true);

		const euTicketUrl = "https://api.hudson.example/v1/hub/ticket";
		const euTicketRes = await runFetch(
			new Request(euTicketUrl, {
				method: "POST",
				headers: {
					authorization: `DPoP ${euAcct.token}`,
					dpop: await dpopFor(euAcct.adminSig, "POST", euTicketUrl, euAcct.token),
				},
			}),
		);
		expect(euTicketRes.status).toBe(200);
		const euTicket = ((await euTicketRes.json()) as { readonly ticket: string }).ticket;

		const euWsConflict = await runFetch(
			new Request(`https://api.hudson.example/v1/ws?t=${euTicket}&jurisdiction=default`, {
				headers: { upgrade: "websocket", "sec-websocket-protocol": HUB_SUBPROTOCOL },
			}),
		);
		expect(euWsConflict.status).toBe(400);

		const euWsOk = (await runFetch(
			new Request(`https://api.hudson.example/v1/ws?t=${euTicket}`, {
				headers: { upgrade: "websocket", "sec-websocket-protocol": HUB_SUBPROTOCOL },
			}),
		)) as WebSocketUpgradeResponse;
		expect(euWsOk.status).toBe(101);

		const euWsReplay = await runFetch(
			new Request(`https://api.hudson.example/v1/ws?t=${euTicket}`, {
				headers: { upgrade: "websocket", "sec-websocket-protocol": HUB_SUBPROTOCOL },
			}),
		);
		expect(euWsReplay.status).toBe(401);

		const euDirUrl = `https://api.hudson.example/v1/accounts/${euAcct.accountId}/directory`;
		expect(
			(
				await runFetch(
					new Request(euDirUrl, {
						headers: {
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(euAcct.adminSig, "GET", euDirUrl, euAcct.token),
						},
					}),
				)
			).status,
		).toBe(200);
		expect(
			(
				await runFetch(
					new Request(`${euDirUrl}?jurisdiction=eu`, {
						headers: {
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(
								euAcct.adminSig,
								"GET",
								`${euDirUrl}?jurisdiction=eu`,
								euAcct.token,
							),
						},
					}),
				)
			).status,
		).toBe(200);
		expect(
			(
				await runFetch(
					new Request(`${euDirUrl}?jurisdiction=default`, {
						headers: {
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(
								euAcct.adminSig,
								"GET",
								`${euDirUrl}?jurisdiction=default`,
								euAcct.token,
							),
						},
					}),
				)
			).status,
		).toBe(400);

		const euPairUrl = "https://api.hudson.example/v1/pairings";
		expect(
			(
				await runFetch(
					new Request(euPairUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(euAcct.adminSig, "POST", euPairUrl, euAcct.token),
						},
						body: JSON.stringify({ kind: "device" }),
					}),
				)
			).status,
		).toBe(201);

		const euEventsUrl = `https://api.hudson.example/v1/accounts/${euAcct.accountId}/events`;
		const euHookToken = createHookPublicToken(
			new TextEncoder().encode(hookUrlKey),
			euAcct.accountId,
			"hk_01J00000000000000000000021",
		);
		expect(
			(
				await runFetch(
					new Request(euEventsUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(euAcct.adminSig, "POST", euEventsUrl, euAcct.token),
						},
						body: JSON.stringify({
							hookId: "hk_01J00000000000000000000021",
							sourceId: "src_01J00000000000000000000021",
							targetId: "account",
							hostId: euAcct.hostId,
							provider: "token",
							verificationMode: "host",
							token: euHookToken,
						}),
					}),
				)
			).status,
		).toBe(201);
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/h/${euHookToken}`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ ping: "eu-auto-routed" }),
					}),
				)
			).status,
		).toBe(202);

		const euArmUrl = `https://api.hudson.example/v1/keeper/${euAcct.accountId}:sbx_eu/arm`;
		expect(
			(
				await runFetch(
					new Request(euArmUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${euAcct.token}`,
							dpop: await dpopFor(euAcct.adminSig, "POST", euArmUrl, euAcct.token),
						},
						body: JSON.stringify({
							state: makeKeeperState(euAcct.accountId, euAcct.hostId, "sbx_eu"),
						}),
					}),
				)
			).status,
		).toBe(200);
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);

		const eventsUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events`;
		const badTargetRes = await runFetch(
			new Request(eventsUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000030",
					sourceId: "src_01J00000000000000000000030",
					targetId: "tgt_01J00000000000000000000030",
					hostId: acctA.hostId,
					provider: "token",
					token: "bad-target-token",
				}),
			}),
		);
		expect(badTargetRes.status).toBe(400);

		const otlpToken = createHookPublicToken(
			new TextEncoder().encode(hookUrlKey),
			acctA.accountId,
			"hk_01J00000000000000000000031",
		);
		expect(
			(
				await runFetch(
					new Request(eventsUrlA, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${acctA.token}`,
							dpop: await dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
						},
						body: JSON.stringify({
							hookId: "hk_01J00000000000000000000031",
							sourceId: "src_01J00000000000000000000031",
							targetId: "account",
							hostId: acctA.hostId,
							provider: "otlp",
							token: otlpToken,
							config: { secret: "prod-otlp-secret-xyz" },
						}),
					}),
				)
			).status,
		).toBe(201);

		for (const otlpUrl of [
			`https://api.hudson.example/h/${otlpToken}/v1/logs`,
			`https://api.hudson.example/h/${otlpToken}`,
		]) {
			expect(
				(
					await runFetch(
						new Request(otlpUrl, {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ resourceLogs: [] }),
						}),
					)
				).status,
			).toBe(401);
			expect(
				(
					await runFetch(
						new Request(otlpUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: "Bearer WRONG",
							},
							body: JSON.stringify({ resourceLogs: [] }),
						}),
					)
				).status,
			).toBe(401);
			expect(
				(
					await runFetch(
						new Request(otlpUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: "Bearer prod-otlp-secret-xyz",
							},
							body: JSON.stringify({ resourceLogs: [] }),
						}),
					)
				).status,
			).toBe(202);
		}

		const delHookUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events/hk_01J00000000000000000000031`;
		expect(
			(
				await runFetch(
					new Request(delHookUrl, {
						method: "DELETE",
						headers: {
							authorization: `DPoP ${acctA.token}`,
							dpop: await dpopFor(acctA.adminSig, "DELETE", delHookUrl, acctA.token),
						},
					}),
				)
			).status,
		).toBe(200);
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/h/${otlpToken}/v1/logs`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer prod-otlp-secret-xyz",
						},
						body: JSON.stringify({ resourceLogs: [] }),
					}),
				)
			).status,
		).toBe(404);

		expect(acctA.hubObj.hub?.account.channelGateway).toBeDefined();
		const chBindingsUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings`;
		const bindingId = "bnd_01J00000000000000000000055";
		const regBindingRes = await runFetch(
			new Request(chBindingsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", chBindingsUrl, acctA.token),
				},
				body: JSON.stringify({
					bindingId,
					platform: "telegram",
					runtime: "gateway",
					hostId: acctA.hostId,
					strangerPolicy: "ignore",
					credentials: {
						botToken: "123:tg-bot-token",
						webhookSecret: "tg-webhook-secret-1",
						ownerAllowList: "9001",
					},
				}),
			}),
		);
		expect(regBindingRes.status).toBe(201);
		const regBindingBody = (await regBindingRes.json()) as {
			readonly bindingId: string;
			readonly inboundPublicKey: string;
			readonly hostId: string;
		};
		expect(regBindingBody.bindingId).toBe(bindingId);
		expect(regBindingBody.hostId).toBe(acctA.hostId);
		const regPubBytes = base64UrlDecode(regBindingBody.inboundPublicKey);
		expect(regPubBytes.byteLength).toBe(65);
		expect(regPubBytes[0]).toBe(0x04);
		expect(regPubBytes.some((b) => b !== 0)).toBe(true);

		const gwStateRes1 = await getGateway(bindingId).fetch(
			new Request("https://gateway.internal/_internal/gateway/state"),
		);
		expect(gwStateRes1.status).toBe(200);
		const gwState1 = (await gwStateRes1.json()) as {
			readonly inboundPublicKey: string;
			readonly bindings: readonly { readonly bindingId: string }[];
		};
		const gwPubBytes = base64UrlDecode(gwState1.inboundPublicKey);
		expect(gwPubBytes.byteLength).toBe(65);
		expect(gwPubBytes[0]).toBe(0x04);
		expect(gwPubBytes.some((b) => b !== 0)).toBe(true);
		expect(gwState1.bindings.some((b) => b.bindingId === bindingId)).toBe(true);

		gateways.delete(bindingId);
		const gwStateRes2 = await getGateway(bindingId).fetch(
			new Request("https://gateway.internal/_internal/gateway/state"),
		);
		const gwState2 = (await gwStateRes2.json()) as { readonly inboundPublicKey: string };
		expect(gwState2.inboundPublicKey).toBe(gwState1.inboundPublicKey);

		const tgWebhookRes = await runFetch(
			new Request(`https://api.hudson.example/ch/${bindingId}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "tg-webhook-secret-1",
				},
				body: JSON.stringify({
					update_id: 777,
					message: {
						message_id: 42,
						date: nowSec,
						chat: { id: 9001, type: "private" },
						from: { id: 9001, first_name: "Owner" },
						text: "Hello Hudson from real Telegram webhook!",
					},
				}),
			}),
		);
		expect(tgWebhookRes.status).toBe(200);
		const tgWebhookBody = (await tgWebhookRes.json()) as {
			readonly accepted: boolean;
			readonly intakeCount: number;
		};
		expect(tgWebhookBody.accepted).toBe(true);
		expect(tgWebhookBody.intakeCount).toBe(1);

		const chListUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels`;
		const chListRes = await runFetch(
			new Request(chListUrl, {
				headers: {
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "GET", chListUrl, acctA.token),
				},
			}),
		);
		expect(chListRes.status).toBe(200);
		const chListBody = (await chListRes.json()) as {
			readonly bindings: readonly { readonly bindingId: string }[];
			readonly notices: readonly { readonly bindingId: string; readonly kind: string }[];
		};
		expect(chListBody.bindings.some((b) => b.bindingId === bindingId)).toBe(true);
		expect(chListBody.notices.some((n) => n.bindingId === bindingId)).toBe(true);

		const unbindUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/${bindingId}`;
		expect(
			(
				await runFetch(
					new Request(unbindUrl, {
						method: "DELETE",
						headers: {
							authorization: `DPoP ${acctA.token}`,
							dpop: await dpopFor(acctA.adminSig, "DELETE", unbindUrl, acctA.token),
						},
					}),
				)
			).status,
		).toBe(200);
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/ch/${bindingId}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": "tg-webhook-secret-1",
						},
						body: JSON.stringify({ update_id: 778 }),
					}),
				)
			).status,
		).toBe(404);

		for (const acct of [acctA, acctB]) {
			const enUrl = "https://api.hudson.example/v1/device-codes/enable";
			expect(
				(
					await runFetch(
						new Request(enUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `DPoP ${acct.token}`,
								dpop: await dpopFor(acct.adminSig, "POST", enUrl, acct.token),
							},
							body: JSON.stringify({ enabled: true }),
						}),
					)
				).status,
			).toBe(200);
		}
		const guestDcSig = p256Keygen();
		const guestDcKx = p256Keygen();
		const guestDcNx = base64UrlEncode(randomBytes(32));
		const dcUrl = "https://api.hudson.example/v1/device-codes";
		const sharedGuestProof = await dpopFor(guestDcSig, "POST", dcUrl);
		const dcResA = await runFetch(
			new Request(dcUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					dpop: sharedGuestProof,
				},
				body: JSON.stringify({
					account: acctA.accountId,
					sig: guestDcSig.jwk,
					kx: guestDcKx.jwk,
					nx: guestDcNx,
				}),
			}),
		);
		expect(dcResA.status).toBe(201);
		const dcReplayOnB = await runFetch(
			new Request(dcUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					dpop: sharedGuestProof,
				},
				body: JSON.stringify({
					account: acctB.accountId,
					sig: guestDcSig.jwk,
					kx: guestDcKx.jwk,
					nx: guestDcNx,
				}),
			}),
		);
		expect(dcReplayOnB.status).toBe(401);
		expect(((await dcReplayOnB.json()) as { readonly error: string }).error).toBe("dpop_replay");

		const misconfiguredHubEmpty = new AccountHubObject(makeSqliteDO("misc-hub-1").cfState, {});
		expect(
			(await misconfiguredHubEmpty.fetch(new Request("https://hub.internal/v1/token"))).status,
		).toBe(503);
		const misconfiguredHubKeeperOnly = new AccountHubObject(makeSqliteDO("misc-hub-2").cfState, {
			KEEPER_KEY: keeperKey,
		});
		const keeperOnlyRes = await misconfiguredHubKeeperOnly.fetch(
			new Request("https://hub.internal/v1/token"),
		);
		expect(keeperOnlyRes.status).toBe(503);
		expect(((await keeperOnlyRes.json()) as { readonly error: string }).error).toBe(
			"misconfigured",
		);

		const misconfiguredGwNoHook = new ChannelGatewayObject(makeSqliteDO("misc-gw-1").cfState, {
			HUB_MASTER_KEY: hubMasterKey,
		});
		expect(
			(await misconfiguredGwNoHook.fetch(new Request("https://gw.internal/ch/bnd_1"))).status,
		).toBe(503);
		const misconfiguredGwKeeperOnly = new ChannelGatewayObject(makeSqliteDO("misc-gw-2").cfState, {
			KEEPER_KEY: keeperKey,
			HOOK_URL_KEY: hookUrlKey,
		});
		expect(
			(await misconfiguredGwKeeperOnly.fetch(new Request("https://gw.internal/ch/bnd_1"))).status,
		).toBe(503);

		const misconfiguredShard = new IngestShardObject(makeSqliteDO("misc-shard-1").cfState, {
			KEEPER_KEY: keeperKey,
		});
		expect(
			(await misconfiguredShard.fetch(new Request("https://shard.internal/__hudson/hook-route/x")))
				.status,
		).toBe(503);

		const misconfiguredKeeper = new SandboxKeeperObject(makeSqliteDO("misc-keeper-1").cfState, {});
		expect(
			(
				await misconfiguredKeeper.fetch(
					new Request(`https://keeper.internal/v1/keeper/${acctA.accountId}:sbx_1/status`),
				)
			).status,
		).toBe(503);

		const wranglerRaw = await Bun.file(`${import.meta.dir}/../wrangler.jsonc`).text();
		const wranglerCfg = JSON.parse(wranglerRaw) as {
			readonly assets: {
				readonly directory: string;
				readonly run_worker_first: readonly string[];
			};
		};
		expect(wranglerCfg.assets.directory).toBe("./public");
		expect(wranglerCfg.assets.run_worker_first).toContain("/m/*");
		const publicIndex = await Bun.file(`${import.meta.dir}/../public/index.html`).text();
		expect(publicIndex.toLowerCase()).toContain("<!doctype html>");
	});

	test("6. Loop-3 E2E adversarial regressions: cross-account channel & hook takeover blocked, real E2E channel delivery with real accountId AAD & DO restart persistence, sealed hook secrets, EU jurisdiction gateway & zero phantom default DOs", async () => {
		const clock = new TestClock(1_760_100_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubMasterKey = "hub-master-loop3-secret-at-least-32-bytes";
		const hookUrlKey = "hook-url-loop3-secret-at-least-32-bytes-long";
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const defaultHubDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const euHubDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const defaultHubs = new Map<string, AccountHubObject>();
		const euHubs = new Map<string, AccountHubObject>();
		const shards = new Map<string, IngestShardObject>();
		const defaultGwDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const euGwDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const defaultGateways = new Map<string, ChannelGatewayObject>();
		const euGateways = new Map<string, ChannelGatewayObject>();

		const getHubObj = (
			map: Map<string, AccountHubObject>,
			dbMap: Map<string, ReturnType<typeof makeSqliteDO>>,
			name: string,
		) => {
			let obj = map.get(name);
			if (!obj) {
				const sqliteDo = dbMap.get(name) ?? makeSqliteDO(name);
				dbMap.set(name, sqliteDo);
				obj = new AccountHubObject(sqliteDo.cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
					WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
				});
				map.set(name, obj);
			}
			return obj;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const makeGwNamespace = (
			map: Map<string, ChannelGatewayObject>,
			dbMap: Map<string, ReturnType<typeof makeSqliteDO>>,
		) => ({
			getByName(name: string) {
				let g = map.get(name);
				if (!g) {
					const sqliteDo = dbMap.get(name) ?? makeSqliteDO(name);
					dbMap.set(name, sqliteDo);
					g = new ChannelGatewayObject(sqliteDo.cfState, {
						HUB_MASTER_KEY: hubMasterKey,
						HOOK_URL_KEY: hookUrlKey,
						BLOBS: blobs,
					});
					map.set(name, g);
				}
				return { fetch: (req: Request) => g.fetch(req) };
			},
		});

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-loop3-secret-at-least-32-bytes-long",
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			PASSKEY_DISCOVERY_KEY: "passkey-loop3-secret-at-least-32-bytes",
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const obj = getHubObj(defaultHubs, defaultHubDbs, name);
					return {
						fetch: (req) => {
							if (!obj.hub) throw new Error("Missing hub");
							return Effect.runPromise(
								obj.hub.handleFetch(req).pipe(Effect.provide(clock.layer())),
							);
						},
					};
				},
				jurisdiction(region) {
					expect(region).toBe("eu");
					return {
						getByName(name) {
							const obj = getHubObj(euHubs, euHubDbs, name);
							return {
								fetch: (req) => {
									if (!obj.hub) throw new Error("Missing eu hub");
									return Effect.runPromise(
										obj.hub.handleFetch(req).pipe(Effect.provide(clock.layer())),
									);
								},
							};
						},
					};
				},
			},
			SHARD: {
				getByName(name) {
					const s = getShard(name);
					return { fetch: (req) => s.fetch(req) };
				},
			},
			GATEWAY: {
				...makeGwNamespace(defaultGateways, defaultGwDbs),
				jurisdiction(region) {
					expect(region).toBe("eu");
					return makeGwNamespace(euGateways, euGwDbs);
				},
			},
		};

		const runFetch = (req: Request) =>
			Effect.runPromise(handleControlFetch(req, env).pipe(Effect.provide(clock.layer())));

		const createAccount = async (jurisdiction?: "eu") => {
			const adminSig = p256Keygen();
			const adminKx = p256Keygen();
			const recoveryKey = p256Keygen();
			const recoveryKx = p256Keygen();
			const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
			const genesis = createGenesisEntry(
				{
					origin: "https://api.hudson.example",
					rpId: "api.hudson.example",
					device: {
						principalId: adminId,
						kind: "device",
						role: "admin",
						name: "Admin",
						sig: adminSig.jwk,
						kx: adminKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "genesis",
					},
					recovery: { sig: recoveryKey.jwk, kx: recoveryKx.jwk },
				},
				adminSig.privateKey,
				nowSec,
			);
			const accountId = accountIdFromGenesis(genesis);
			const regRes = await runFetch(
				new Request(
					jurisdiction === "eu"
						? "https://api.hudson.example/v1/register?jurisdiction=eu"
						: "https://api.hudson.example/v1/register",
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							entries: [genesis],
							...(jurisdiction === "eu" ? { jurisdiction: "eu" } : {}),
						}),
					},
				),
			);
			expect(regRes.status).toBe(201);

			const hostSig = p256Keygen();
			const hostKx = p256Keygen();
			const hostId = hostIdFromSigningKey(hostSig.jwk);
			const hostPrincipalId = "p_bbbbbbbbbbbbbbbbbbbb";
			const addHost = signMembershipEntry(
				createNextMembershipEntry(genesis, {
					ts: nowSec + 1,
					op: "add_principal",
					signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
					body: {
						principalId: hostPrincipalId,
						kind: "host",
						role: "host",
						name: "Primary Host",
						sig: hostSig.jwk,
						kx: hostKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "pairing",
						hostId,
					},
				}),
				adminSig.privateKey,
			);
			const hubObj = (jurisdiction === "eu" ? euHubs : defaultHubs).get(accountId);
			if (!hubObj?.hub) throw new Error("Expected AccountHubObject");
			await runEffect(
				hubObj.hub.account.membership.appendEntries({ accountId, entries: [addHost] }),
			);

			const dpopFor = (
				kp: ReturnType<typeof p256Keygen>,
				method: string,
				url: string,
				accessToken?: string,
			) =>
				runEffect(
					createDpopProof(
						{
							request: { method, url },
							publicKey: kp.jwk,
							...(accessToken !== undefined ? { accessToken } : {}),
						},
						kp.privateKey,
					),
				);

			const tokenUrl = "https://api.hudson.example/v1/token";
			const tokRes = await runFetch(
				new Request(tokenUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						dpop: await dpopFor(adminSig, "POST", tokenUrl),
					},
					body: JSON.stringify({ account: accountId, principal: adminId }),
				}),
			);
			expect(tokRes.status).toBe(200);
			const { access_token: token } = (await tokRes.json()) as { readonly access_token: string };
			return {
				accountId,
				adminId,
				adminSig,
				recoveryKey,
				hostId,
				hostKx,
				token,
				dpopFor,
				hubObj,
			};
		};

		const acctA = await createAccount();
		const acctB = await createAccount();
		const euAcct = await createAccount("eu");

		expect(defaultHubs.has(euAcct.accountId)).toBe(false);
		const euRecoveryUrl = `https://api.hudson.example/v1/accounts/${euAcct.accountId}/log`;
		const euRecoveryRes = await runFetch(
			new Request(euRecoveryUrl, {
				method: "GET",
				headers: { dpop: await euAcct.dpopFor(euAcct.recoveryKey, "GET", euRecoveryUrl) },
			}),
		);
		expect(euRecoveryRes.status).toBe(200);
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);
		const euHookDirectRes = await runFetch(
			new Request(`https://api.hudson.example/h/missing-tok?account=${euAcct.accountId}`, {
				method: "POST",
				body: "{}",
			}),
		);
		expect(euHookDirectRes.status).toBe(404);
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);

		const chUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings`;
		const bindARes = await runFetch(
			new Request(chUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", chUrlA, acctA.token),
				},
				body: JSON.stringify({
					bindingId: "bnd_owner_a",
					platform: "telegram",
					hostId: acctA.hostId,
					credentials: { botToken: "bot-a", webhookSecret: "sec-a-secret" },
				}),
			}),
		);
		expect(bindARes.status).toBe(201);

		const chUrlB = `https://api.hudson.example/v1/accounts/${acctB.accountId}/channels/bindings`;
		const takeoverRes = await runFetch(
			new Request(chUrlB, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctB.token}`,
					dpop: await acctB.dpopFor(acctB.adminSig, "POST", chUrlB, acctB.token),
				},
				body: JSON.stringify({
					bindingId: "bnd_owner_a",
					platform: "telegram",
					hostId: acctB.hostId,
					credentials: { botToken: "bot-b", webhookSecret: "sec-b-evil" },
				}),
			}),
		);
		expect(takeoverRes.status).toBe(403);

		const gwA = defaultGateways.get("bnd_owner_a");
		if (!gwA) throw new Error("Expected gateway bnd_owner_a");
		const gwDirectEvilDel = await gwA.fetch(
			new Request("https://gateway.internal/_internal/bindings/bnd_owner_a", {
				method: "DELETE",
				headers: { "x-hudson-account": acctB.accountId },
			}),
		);
		expect(gwDirectEvilDel.status).toBe(403);

		const idUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_owner_a/identities`;
		const linkIdRes = await runFetch(
			new Request(idUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", idUrlA, acctA.token),
				},
				body: JSON.stringify({
					platformUserId: "424242",
					principalKind: "owner",
					display: "Chris",
				}),
			}),
		);
		expect(linkIdRes.status).toBe(201);

		const tgPayload = JSON.stringify({
			update_id: 9001,
			message: {
				message_id: 77,
				date: nowSec,
				chat: { id: 424242, type: "private" },
				from: { id: 424242, is_bot: false, first_name: "Chris" },
				text: "Hello Chief over real E2E Telegram!",
			},
		});
		const tgHookRes = await runFetch(
			new Request("https://api.hudson.example/ch/bnd_owner_a", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "sec-a-secret",
				},
				body: tgPayload,
			}),
		);
		expect(tgHookRes.status).toBe(200);
		const tgHookBody = (await tgHookRes.json()) as {
			readonly accepted: boolean;
			readonly intakeCount: number;
			readonly burstIds?: readonly string[];
		};
		expect(tgHookBody.accepted).toBe(true);
		expect(tgHookBody.intakeCount).toBe(1);
		expect(tgHookBody.burstIds?.length).toBe(1);

		const persistedGwDb = defaultGwDbs.get("bnd_owner_a");
		if (!persistedGwDb) throw new Error("Expected persisted gateway DB");
		defaultGateways.set(
			"bnd_owner_a",
			new ChannelGatewayObject(persistedGwDb.cfState, {
				HUB_MASTER_KEY: hubMasterKey,
				HOOK_URL_KEY: hookUrlKey,
				BLOBS: blobs,
			}),
		);

		const flushUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_owner_a/offers/flush`;
		const flushRes = await runFetch(
			new Request(flushUrlA, {
				method: "POST",
				headers: {
					authorization: `DPoP ${acctA.token}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", flushUrlA, acctA.token),
				},
			}),
		);
		expect(flushRes.status).toBe(200);
		const flushBody = (await flushRes.json()) as {
			readonly offers: readonly {
				readonly burstId: string;
				readonly bindingId: string;
				readonly hostId: string;
				readonly offer: string;
			}[];
		};
		expect(flushBody.offers.length).toBe(1);
		const offered = flushBody.offers[0];
		if (!offered) throw new Error("Expected offered channel burst");
		expect(offered.hostId).toBe(acctA.hostId);

		const opened = await runEffect(
			openChannelOffer({
				bytes: base64UrlDecode(offered.offer),
				accountId: acctA.accountId,
				resolveInboundKey: () => Effect.succeed(acctA.hostKx.privateKey),
			}),
		);
		expect(opened.text).toBe("Hello Chief over real E2E Telegram!");
		expect(opened.principal.kind).toBe("owner");
		expect(opened.pairedOwner?.account).toBe(acctA.accountId);

		const ackUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_owner_a/offers/${offered.burstId}/ack`;
		const ackRes = await runFetch(
			new Request(ackUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", ackUrlA, acctA.token),
				},
				body: JSON.stringify({ hostId: acctA.hostId, state: "consumed" }),
			}),
		);
		expect(ackRes.status).toBe(200);

		const chUrlEu = `https://api.hudson.example/v1/accounts/${euAcct.accountId}/channels/bindings`;
		const bindEuRes = await runFetch(
			new Request(chUrlEu, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${euAcct.token}`,
					dpop: await euAcct.dpopFor(euAcct.adminSig, "POST", chUrlEu, euAcct.token),
				},
				body: JSON.stringify({
					bindingId: "bnd_eu_only",
					platform: "telegram",
					hostId: euAcct.hostId,
					credentials: { botToken: "bot-eu", webhookSecret: "sec-eu" },
				}),
			}),
		);
		expect(bindEuRes.status).toBe(201);
		expect(euGateways.has("bnd_eu_only")).toBe(true);
		expect(defaultGateways.has("bnd_eu_only")).toBe(false);

		const eventsUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events`;
		const hookIdA = "hk_01J00000000000000000000081";
		const hookTokA = createHookPublicToken(
			new TextEncoder().encode(hookUrlKey),
			acctA.accountId,
			hookIdA,
		);
		const regHookA = await runFetch(
			new Request(eventsUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await acctA.dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
				},
				body: JSON.stringify({
					hookId: hookIdA,
					sourceId: "src_01J00000000000000000000081",
					targetId: "account",
					hostId: acctA.hostId,
					provider: "github",
					token: hookTokA,
					config: { secret: "gh-super-secret-xyz", repo: "hudson/hawk" },
				}),
			}),
		);
		expect(regHookA.status).toBe(201);
		const regHookBody = (await regHookA.json()) as {
			readonly config: Record<string, unknown>;
		};
		expect(regHookBody.config.secret).toBeUndefined();
		expect(regHookBody.config.repo).toBe("hudson/hawk");
		const hubDbA = defaultHubDbs.get(acctA.accountId);
		if (!hubDbA) throw new Error("Expected hub DB for account A");
		const rawCfgRows = hubDbA.storage.sql
			.exec<{ readonly config_json: string }>(
				"SELECT config_json FROM event_hooks WHERE hook_id = ?",
				hookIdA,
			)
			.toArray();
		expect(rawCfgRows[0]?.config_json).toBeDefined();
		expect(rawCfgRows[0]?.config_json).not.toContain("gh-super-secret-xyz");

		const eventsUrlB = `https://api.hudson.example/v1/accounts/${acctB.accountId}/events`;
		const hijackHookRes = await runFetch(
			new Request(eventsUrlB, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctB.token}`,
					dpop: await acctB.dpopFor(acctB.adminSig, "POST", eventsUrlB, acctB.token),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000082",
					sourceId: "src_01J00000000000000000000082",
					targetId: "account",
					hostId: acctB.hostId,
					provider: "github",
					token: hookTokA,
					config: { secret: "evil-secret" },
				}),
			}),
		);
		expect(hijackHookRes.status).toBe(403);

		const ghBody = JSON.stringify({ ref: "refs/heads/main", commits: [] });
		const ghSig = `sha256=${hexEncode(hmacSha256(new TextEncoder().encode("gh-super-secret-xyz"), new TextEncoder().encode(ghBody)))}`;
		const ghDeliverRes = await runFetch(
			new Request(`https://api.hudson.example/h/${hookTokA}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-github-event": "push",
					"x-github-delivery": "deliv-loop3-1",
					"x-hub-signature-256": ghSig,
				},
				body: ghBody,
			}),
		);
		expect(ghDeliverRes.status).toBe(202);
		if (!acctA.hubObj.hub || !acctB.hubObj.hub) throw new Error("Expected hubs");
		expect(
			await runEffect(acctA.hubObj.hub.account.eventQueue.countHeldForHost(acctA.hostId)),
		).toBe(1);
		expect(
			await runEffect(acctB.hubObj.hub.account.eventQueue.countHeldForHost(acctB.hostId)),
		).toBe(0);
	});

	test("7. Ring-4 Opus Gate E2E fixes: EventQueue offers/ACK/R2 payload, Channel epoch >= 1 + /epoch sync + restart persistence, server-minted hook tokens & fail-closed HOOK_URL_KEY, production email route registration & EU email delivery, bounded shard DOs & zero phantom DOs on /h/, /ch/, OAuth, 2nd link-code re-mint, read-only gateway state, concurrent 403 rollback, wrangler BLOBS", async () => {
		const clock = new TestClock(1_760_300_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubMasterKey = "hub-master-ring4-secret-at-least-32-bytes";
		const hookUrlKey = "hook-url-ring4-secret-at-least-32-bytes-long";
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const defaultHubDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const euHubDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const defaultHubs = new Map<string, AccountHubObject>();
		const euHubs = new Map<string, AccountHubObject>();
		const shards = new Map<string, IngestShardObject>();
		const defaultGwDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const euGwDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const defaultGateways = new Map<string, ChannelGatewayObject>();
		const euGateways = new Map<string, ChannelGatewayObject>();

		const getHubObj = (
			map: Map<string, AccountHubObject>,
			dbMap: Map<string, ReturnType<typeof makeSqliteDO>>,
			name: string,
		) => {
			let obj = map.get(name);
			if (!obj) {
				const sqliteDo = dbMap.get(name) ?? makeSqliteDO(name);
				dbMap.set(name, sqliteDo);
				obj = new AccountHubObject(sqliteDo.cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
					WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
				});
				map.set(name, obj);
			}
			return obj;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const makeGwNamespace = (
			map: Map<string, ChannelGatewayObject>,
			dbMap: Map<string, ReturnType<typeof makeSqliteDO>>,
		) => ({
			getByName(name: string) {
				let g = map.get(name);
				if (!g) {
					const sqliteDo = dbMap.get(name) ?? makeSqliteDO(name);
					dbMap.set(name, sqliteDo);
					g = new ChannelGatewayObject(sqliteDo.cfState, {
						HUB_MASTER_KEY: hubMasterKey,
						HOOK_URL_KEY: hookUrlKey,
						BLOBS: blobs,
					});
					map.set(name, g);
				}
				return { fetch: (req: Request) => g.fetch(req) };
			},
		});

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-ring4-secret-at-least-32-bytes-long",
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			INBOUND_EMAIL_DOMAIN: "mail.hudson.example",
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const obj = getHubObj(defaultHubs, defaultHubDbs, name);
					return {
						fetch: (req) => {
							if (!obj.hub) throw new Error("Missing hub");
							return runEffect(obj.hub.handleFetch(req));
						},
					};
				},
				jurisdiction(region) {
					expect(region).toBe("eu");
					return {
						getByName(name) {
							const obj = getHubObj(euHubs, euHubDbs, name);
							return {
								fetch: (req) => {
									if (!obj.hub) throw new Error("Missing eu hub");
									return runEffect(obj.hub.handleFetch(req));
								},
							};
						},
					};
				},
			},
			SHARD: {
				getByName(name) {
					return { fetch: (req) => getShard(name).fetch(req) };
				},
			},
			GATEWAY: {
				...makeGwNamespace(defaultGateways, defaultGwDbs),
				jurisdiction(region) {
					expect(region).toBe("eu");
					return makeGwNamespace(euGateways, euGwDbs);
				},
			},
		};

		const runFetch = (req: Request, customEnv: ControlWorkerEnv = env) =>
			runEffect(handleControlFetch(req, customEnv));

		const dpopFor = (
			kp: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
			accessToken?: string,
		) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: kp.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					kp.privateKey,
				),
			);

		const createAccount = async (jurisdiction?: "eu") => {
			const adminSig = p256Keygen();
			const adminKx = p256Keygen();
			const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
			const genesis = createGenesisEntry(
				{
					origin: "https://api.hudson.example",
					rpId: "api.hudson.example",
					device: {
						principalId: adminId,
						kind: "device",
						role: "admin",
						name: "Admin",
						sig: adminSig.jwk,
						kx: adminKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "genesis",
					},
				},
				adminSig.privateKey,
				nowSec,
			);
			const accountId = accountIdFromGenesis(genesis);
			const regRes = await runFetch(
				new Request(
					jurisdiction === "eu"
						? "https://api.hudson.example/v1/register?jurisdiction=eu"
						: "https://api.hudson.example/v1/register",
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							entries: [genesis],
							...(jurisdiction === "eu" ? { jurisdiction: "eu" } : {}),
						}),
					},
				),
			);
			expect(regRes.status).toBe(201);

			const hostSig = p256Keygen();
			const hostKx = p256Keygen();
			const hostId = hostIdFromSigningKey(hostSig.jwk);
			const hostPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
			const memberSig = p256Keygen();
			const memberKx = p256Keygen();
			const memberPrinId = "p_dddddddddddddddddddd";
			const addHost = signMembershipEntry(
				createNextMembershipEntry(genesis, {
					ts: nowSec + 1,
					op: "add_principal",
					signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
					body: {
						principalId: hostPrinId,
						kind: "host",
						role: "host",
						name: "Primary Host",
						sig: hostSig.jwk,
						kx: hostKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "pairing",
						hostId,
					},
				}),
				adminSig.privateKey,
			);
			const addMember = signMembershipEntry(
				createNextMembershipEntry(addHost, {
					ts: nowSec + 2,
					op: "add_principal",
					signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
					body: {
						principalId: memberPrinId,
						kind: "device",
						role: "member",
						name: "Member Device",
						sig: memberSig.jwk,
						kx: memberKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "pairing",
					},
				}),
				adminSig.privateKey,
			);
			const hubObj = (jurisdiction === "eu" ? euHubs : defaultHubs).get(accountId);
			if (!hubObj?.hub) throw new Error("Expected AccountHubObject");
			await runEffect(
				hubObj.hub.account.membership.appendEntries({
					accountId,
					entries: [addHost, addMember],
				}),
			);

			const issueTok = async (sig: ReturnType<typeof p256Keygen>, principal: string) => {
				const tokUrl = "https://api.hudson.example/v1/token";
				const tokRes = await runFetch(
					new Request(tokUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: await dpopFor(sig, "POST", tokUrl),
						},
						body: JSON.stringify({ account: accountId, principal }),
					}),
				);
				expect(tokRes.status).toBe(200);
				return ((await tokRes.json()) as { readonly access_token: string }).access_token;
			};

			const token = await issueTok(adminSig, adminId);
			const hostToken = await issueTok(hostSig, hostPrinId);
			const memberToken = await issueTok(memberSig, memberPrinId);
			return {
				accountId,
				adminId,
				adminSig,
				hostId,
				hostSig,
				hostKx,
				memberSig,
				token,
				hostToken,
				memberToken,
				hubObj,
			};
		};

		const acctA = await createAccount();
		const acctB = await createAccount();
		const euAcct = await createAccount("eu");

		const eventsUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events`;
		const { HOOK_URL_KEY: _omittedHookKey, ...envNoHookKey } = env;
		const missingKeyRes = await runFetch(
			new Request(eventsUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000201",
					sourceId: "src_01J00000000000000000000201",
					targetId: "account",
					hostId: acctA.hostId,
					provider: "token",
				}),
			}),
			envNoHookKey,
		);
		expect(missingKeyRes.status).toBe(503);
		expect(((await missingKeyRes.json()) as { readonly error: string }).error).toBe(
			"misconfigured",
		);

		const mintedHookRes = await runFetch(
			new Request(eventsUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000202",
					sourceId: "src_01J00000000000000000000202",
					targetId: "account",
					hostId: acctA.hostId,
					provider: "token",
					verificationMode: "host",
				}),
			}),
		);
		expect(mintedHookRes.status).toBe(201);
		const mintedHook = (await mintedHookRes.json()) as {
			readonly hookId: string;
			readonly token: string;
			readonly hookUrl: string;
		};
		expect(mintedHook.token.length).toBe(43);
		expect(mintedHook.hookUrl).toBe(`https://api.hudson.example/h/${mintedHook.token}`);

		const inlineHookDeliver = await runFetch(
			new Request(mintedHook.hookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ event: "inline-ring4" }),
			}),
		);
		expect(inlineHookDeliver.status).toBe(202);

		const bigEventBody = JSON.stringify({ big: "B".repeat(R11_OFFLOAD_THRESHOLD_BYTES + 2048) });
		const bigHookDeliver = await runFetch(
			new Request(mintedHook.hookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: bigEventBody,
			}),
		);
		expect(bigHookDeliver.status).toBe(202);

		const offersUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events/offers?host=${acctA.hostId}&limit=10`;
		const hostOffersRes = await runFetch(
			new Request(offersUrlA, {
				method: "GET",
				headers: {
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "GET", offersUrlA, acctA.hostToken),
				},
			}),
		);
		expect(hostOffersRes.status).toBe(200);
		const hostOffers = (await hostOffersRes.json()) as {
			readonly hostId: string;
			readonly offers: readonly {
				readonly eventId: string;
				readonly payloadKind: string;
				readonly payloadBase64Url?: string;
				readonly r2Key?: string;
			}[];
		};
		expect(hostOffers.hostId).toBe(acctA.hostId);
		expect(hostOffers.offers.length).toBe(2);
		const r2Event = hostOffers.offers.find((o) => o.payloadKind === "r2_offload");
		expect(r2Event?.r2Key).toBeTruthy();
		if (!r2Event) throw new Error("Expected R2-offloaded event offer");

		const r2FetchUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events/offers/${r2Event.eventId}/payload?host=${acctA.hostId}`;
		const r2FetchRes = await runFetch(
			new Request(r2FetchUrl, {
				method: "GET",
				headers: {
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "GET", r2FetchUrl, acctA.hostToken),
				},
			}),
		);
		expect(r2FetchRes.status).toBe(200);
		expect((await r2FetchRes.arrayBuffer()).byteLength).toBeGreaterThan(
			R11_OFFLOAD_THRESHOLD_BYTES,
		);

		const ackUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/events/offers/ack`;
		const ackResA = await runFetch(
			new Request(ackUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "POST", ackUrlA, acctA.hostToken),
				},
				body: JSON.stringify({
					hostId: acctA.hostId,
					eventIds: hostOffers.offers.map((o) => o.eventId),
				}),
			}),
		);
		expect(ackResA.status).toBe(200);
		expect(((await ackResA.json()) as { readonly ackedCount: number }).ackedCount).toBe(2);

		const afterAckOffers = await runFetch(
			new Request(offersUrlA, {
				method: "GET",
				headers: {
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "GET", offersUrlA, acctA.hostToken),
				},
			}),
		);
		expect(afterAckOffers.status).toBe(200);
		expect(
			((await afterAckOffers.json()) as { readonly offers: readonly unknown[] }).offers.length,
		).toBe(0);

		const euEventsUrl = `https://api.hudson.example/v1/accounts/${euAcct.accountId}/events`;
		const euEmailHookRes = await runFetch(
			new Request(euEventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${euAcct.token}`,
					dpop: await dpopFor(euAcct.adminSig, "POST", euEventsUrl, euAcct.token),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000203",
					sourceId: "src_01J00000000000000000000203",
					targetId: "account",
					hostId: euAcct.hostId,
					provider: "email",
					emailSlug: "eu-inbox",
				}),
			}),
		);
		expect(euEmailHookRes.status).toBe(201);
		const euEmailHook = (await euEmailHookRes.json()) as {
			readonly token: string;
			readonly emailSlug: string;
			readonly emailAddress: string;
		};
		expect(euEmailHook.emailSlug).toBe("eu-inbox");
		expect(euEmailHook.emailAddress).toBe(`eu-inbox+${euEmailHook.token}@mail.hudson.example`);

		const hijackEmailUrl = `https://api.hudson.example/v1/accounts/${acctB.accountId}/events/email-routes`;
		const hijackEmailRes = await runFetch(
			new Request(hijackEmailUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctB.token}`,
					dpop: await dpopFor(acctB.adminSig, "POST", hijackEmailUrl, acctB.token),
				},
				body: JSON.stringify({
					slug: "eu-inbox",
					hookId: "hk_01J00000000000000000000204",
				}),
			}),
		);
		expect(hijackEmailRes.status).toBe(403);

		let emailRejected: string | undefined;
		const mimeBytes = new TextEncoder().encode("Subject: EU test\r\n\r\nHello EU!");
		await runEffect(
			handleControlEmail(
				{
					from: "sender@example.com",
					to: euEmailHook.emailAddress,
					headers: new Headers(),
					rawSize: mimeBytes.byteLength,
					raw: new ReadableStream({
						start(c) {
							c.enqueue(mimeBytes);
							c.close();
						},
					}),
					setReject(reason) {
						emailRejected = reason;
					},
				},
				env,
			),
		);
		expect(emailRejected).toBeUndefined();
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);

		const chUrlA = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings`;
		const bindEpochRes = await runFetch(
			new Request(chUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", chUrlA, acctA.token),
				},
				body: JSON.stringify({
					bindingId: "bnd_epoch_test",
					platform: "telegram",
					hostId: acctA.hostId,
					credentials: { botToken: "bot-ep", webhookSecret: "sec-ep-1" },
				}),
			}),
		);
		expect(bindEpochRes.status).toBe(201);

		const linkCodeUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_epoch_test/link-code`;
		const lc1Res = await runFetch(
			new Request(linkCodeUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", linkCodeUrl, acctA.token),
				},
				body: "{}",
			}),
		);
		expect(lc1Res.status).toBe(201);
		const lc1 = (await lc1Res.json()) as { readonly code: string };
		const lc2Res = await runFetch(
			new Request(linkCodeUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", linkCodeUrl, acctA.token),
				},
				body: "{}",
			}),
		);
		expect(lc2Res.status).toBe(201);
		const lc2 = (await lc2Res.json()) as { readonly code: string };
		expect(lc2.code).not.toBe(lc1.code);

		const linkIdUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_epoch_test/identities`;
		expect(
			(
				await runFetch(
					new Request(linkIdUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${acctA.token}`,
							dpop: await dpopFor(acctA.adminSig, "POST", linkIdUrl, acctA.token),
						},
						body: JSON.stringify({
							platformUserId: "515151",
							principalKind: "owner",
							display: "Owner",
						}),
					}),
				)
			).status,
		).toBe(201);

		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/ch/bnd_epoch_test", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": "sec-ep-1",
						},
						body: JSON.stringify({
							update_id: 101,
							message: {
								message_id: 1,
								date: nowSec,
								chat: { id: 515151, type: "private" },
								from: { id: 515151, is_bot: false, first_name: "Owner" },
								text: "First epoch check",
							},
						}),
					}),
				)
			).status,
		).toBe(200);

		const flushUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_epoch_test/offers/flush`;
		const flush1Res = await runFetch(
			new Request(flushUrl, {
				method: "POST",
				headers: {
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", flushUrl, acctA.token),
				},
			}),
		);
		expect(flush1Res.status).toBe(200);
		const flush1 = (await flush1Res.json()) as {
			readonly offers: readonly { readonly burstId: string; readonly offer: string }[];
		};
		expect(flush1.offers.length).toBe(1);
		const opened1 = await runEffect(
			openChannelOffer({
				bytes: base64UrlDecode(flush1.offers[0]?.offer ?? ""),
				accountId: acctA.accountId,
				resolveInboundKey: () => Effect.succeed(acctA.hostKx.privateKey),
			}),
		);
		expect(opened1.epoch).toBe(1);

		const ackBurst1Url = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_epoch_test/offers/${flush1.offers[0]?.burstId}/ack`;
		expect(
			(
				await runFetch(
					new Request(ackBurst1Url, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${acctA.hostToken}`,
							dpop: await dpopFor(acctA.hostSig, "POST", ackBurst1Url, acctA.hostToken),
						},
						body: JSON.stringify({ hostId: acctA.hostId, state: "consumed" }),
					}),
				)
			).status,
		).toBe(200);

		const epochUrl = `https://api.hudson.example/v1/accounts/${acctA.accountId}/channels/bindings/bnd_epoch_test/epoch`;
		expect(
			(
				await runFetch(
					new Request(epochUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${acctA.hostToken}`,
							dpop: await dpopFor(acctA.hostSig, "POST", epochUrl, acctA.hostToken),
						},
						body: JSON.stringify({ hostId: acctA.hostId, epoch: 0 }),
					}),
				)
			).status,
		).toBe(400);

		const epochUpdateRes = await runFetch(
			new Request(epochUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "POST", epochUrl, acctA.hostToken),
				},
				body: JSON.stringify({ hostId: acctA.hostId, epoch: 4, state: "settled" }),
			}),
		);
		expect(epochUpdateRes.status).toBe(200);

		const epDb = defaultGwDbs.get("bnd_epoch_test");
		if (!epDb) throw new Error("Expected bnd_epoch_test DB");
		defaultGateways.set(
			"bnd_epoch_test",
			new ChannelGatewayObject(epDb.cfState, {
				HUB_MASTER_KEY: hubMasterKey,
				HOOK_URL_KEY: hookUrlKey,
				BLOBS: blobs,
			}),
		);

		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/ch/bnd_epoch_test", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": "sec-ep-1",
						},
						body: JSON.stringify({
							update_id: 102,
							message: {
								message_id: 2,
								date: nowSec + 5,
								chat: { id: 515151, type: "private" },
								from: { id: 515151, is_bot: false, first_name: "Owner" },
								text: "Post-restart epoch check",
							},
						}),
					}),
				)
			).status,
		).toBe(200);

		const flush2Res = await runFetch(
			new Request(flushUrl, {
				method: "POST",
				headers: {
					authorization: `DPoP ${acctA.hostToken}`,
					dpop: await dpopFor(acctA.hostSig, "POST", flushUrl, acctA.hostToken),
				},
			}),
		);
		expect(flush2Res.status).toBe(200);
		const flush2 = (await flush2Res.json()) as {
			readonly offers: readonly { readonly offer: string }[];
		};
		expect(flush2.offers.length).toBe(1);
		const opened2 = await runEffect(
			openChannelOffer({
				bytes: base64UrlDecode(flush2.offers[0]?.offer ?? ""),
				accountId: acctA.accountId,
				resolveInboundKey: () => Effect.succeed(acctA.hostKx.privateKey),
			}),
		);
		expect(opened2.epoch).toBe(4);

		const gwCountBeforeProbes = defaultGateways.size + euGateways.size;
		for (let i = 0; i < 10; i++) {
			const badHookProbe = await runFetch(
				new Request(`https://api.hudson.example/h/junk-short-${i}`, {
					method: "POST",
					body: "{}",
				}),
			);
			expect(badHookProbe.status).toBe(404);
			const validLenProbe = base64UrlEncode(randomBytes(32));
			const validSyntaxHookProbe = await runFetch(
				new Request(`https://api.hudson.example/h/${validLenProbe}`, {
					method: "POST",
					body: "{}",
				}),
			);
			expect(validSyntaxHookProbe.status).toBe(404);
			const chProbe = await runFetch(
				new Request(`https://api.hudson.example/ch/random-binding-${i}`, {
					method: "POST",
					body: "{}",
				}),
			);
			expect(chProbe.status).toBe(404);
		}
		expect(defaultGateways.size + euGateways.size).toBe(gwCountBeforeProbes);
		const hookShardNames = [...shards.keys()].filter((k) => k.startsWith("hook-idx:"));
		const bindingShardNames = [...shards.keys()].filter((k) => k.startsWith("binding-idx:"));
		expect(hookShardNames.length).toBeLessThanOrEqual(16);
		expect(bindingShardNames.length).toBeLessThanOrEqual(16);
		expect([...shards.keys()].some((k) => k.startsWith("hook:"))).toBe(false);
		expect([...shards.keys()].some((k) => k.startsWith("binding:"))).toBe(false);

		const euOauthState = base64UrlEncode(
			new TextEncoder().encode(
				JSON.stringify({ account: euAcct.accountId, host: euAcct.hostId, state: "eu-cb-1" }),
			),
		);
		const euOauthRes = await runFetch(
			new Request(
				`https://api.hudson.example/v1/oauth/callback?code=eucode1&state=${euOauthState}`,
			),
		);
		expect(euOauthRes.status).toBe(200);
		expect(defaultHubs.has(euAcct.accountId)).toBe(false);
		if (!euAcct.hubObj.hub) throw new Error("Expected EU hub");
		expect(
			await runEffect(euAcct.hubObj.hub.account.mailbox.countPendingForHost(euAcct.hostId)),
		).toBe(1);

		const nonexistentAcct = "acct_zzzzzzzzzzzzzzzzzzzzzzzzzz";
		const missingOauthState = base64UrlEncode(
			new TextEncoder().encode(
				JSON.stringify({ account: nonexistentAcct, host: acctA.hostId, state: "ghost-1" }),
			),
		);
		const missingOauthRes = await runFetch(
			new Request(
				`https://api.hudson.example/v1/oauth/callback?code=nope&state=${missingOauthState}`,
			),
		);
		expect(missingOauthRes.status).toBe(404);
		expect(defaultHubs.has(nonexistentAcct)).toBe(false);
		expect(euHubs.has(nonexistentAcct)).toBe(false);

		const freshGwDb = makeSqliteDO("fresh-gw-readonly");
		const freshGw = new ChannelGatewayObject(freshGwDb.cfState, {
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			BLOBS: blobs,
		});
		const freshStateRes = await freshGw.fetch(
			new Request("https://gateway.internal/_internal/gateway/state"),
		);
		expect(freshStateRes.status).toBe(200);
		const freshState = (await freshStateRes.json()) as {
			readonly inboundPublicKey: string | null;
			readonly inboundEpoch: number | null;
		};
		expect(freshState.inboundPublicKey).toBeNull();
		expect(freshState.inboundEpoch).toBeNull();
		expect(
			freshGwDb.storage.sql
				.exec<{ readonly c: number }>("SELECT COUNT(*) AS c FROM account_meta")
				.one().c,
		).toBe(0);

		const raceEnv: ControlWorkerEnv = {
			...env,
			SHARD: {
				getByName(name) {
					return {
						fetch: async (req) => {
							if (
								req.method === "PUT" &&
								(new URL(req.url).pathname.startsWith("/__hudson/hook-route-digest/") ||
									new URL(req.url).pathname.startsWith("/__hudson/channel-binding-route/"))
							) {
								return Response.json({ error: "forbidden" }, { status: 403 });
							}
							return getShard(name).fetch(req);
						},
					};
				},
			},
		};
		const raceHookId = "hk_01J00000000000000000000299";
		const raceHookRes = await runFetch(
			new Request(eventsUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", eventsUrlA, acctA.token),
				},
				body: JSON.stringify({
					hookId: raceHookId,
					sourceId: "src_01J00000000000000000000299",
					targetId: "account",
					hostId: acctA.hostId,
					provider: "token",
				}),
			}),
			raceEnv,
		);
		expect(raceHookRes.status).toBe(403);
		if (!acctA.hubObj.hub) throw new Error("Expected hubA");
		const rolledBackHook = await runEffect(
			acctA.hubObj.hub.account.eventIntake.getHook(raceHookId),
		);
		expect(rolledBackHook?.active ?? false).toBe(false);

		const raceBindRes = await runFetch(
			new Request(chUrlA, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${acctA.token}`,
					dpop: await dpopFor(acctA.adminSig, "POST", chUrlA, acctA.token),
				},
				body: JSON.stringify({
					bindingId: "bnd_race_rollback",
					platform: "telegram",
					hostId: acctA.hostId,
					credentials: { botToken: "bot-race" },
				}),
			}),
			raceEnv,
		);
		expect(raceBindRes.status).toBe(403);
		expect(
			await runEffect(acctA.hubObj.hub.account.channelBindings.getBinding("bnd_race_rollback")),
		).toBeUndefined();

		const wranglerRaw = await Bun.file(`${import.meta.dir}/../wrangler.jsonc`).text();
		const wranglerCfg = JSON.parse(wranglerRaw) as {
			readonly r2_buckets?: readonly {
				readonly binding: string;
				readonly bucket_name: string;
			}[];
		};
		expect(
			wranglerCfg.r2_buckets?.some(
				(b) => b.binding === "BLOBS" && b.bucket_name === "hudson-control-blobs",
			),
		).toBe(true);
	});

	test("8. Ring-4 hardening E2E: P1-5 /epoch re-keying, P2-9 rogue host takeover & 999999 jump blocked, P1-7 real email & OTLP offers, P1-8 nack anti-HOL & P2-23 R2 ACK cleanup, P2-11 passkey zero phantom DOs, P2-12 passkey/OAuth rate limits + 64-cap, P2-13 per-hook/per-binding rate-limit isolation", async () => {
		const clock = new TestClock(1_760_400_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubMasterKey = "hub-master-r4h-secret-at-least-32-bytes";
		const hookUrlKey = "hook-url-r4h-secret-at-least-32-bytes-long";
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const defaultHubs = new Map<string, AccountHubObject>();
		const euHubs = new Map<string, AccountHubObject>();
		const shards = new Map<string, IngestShardObject>();
		const gateways = new Map<string, ChannelGatewayObject>();

		const getHubObj = (map: Map<string, AccountHubObject>, name: string) => {
			let obj = map.get(name);
			if (!obj) {
				obj = new AccountHubObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
					WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
				});
				map.set(name, obj);
			}
			return obj;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-r4h-secret-at-least-32-bytes-long",
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			INBOUND_EMAIL_DOMAIN: "mail.hudson.example",
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const obj = getHubObj(defaultHubs, name);
					return {
						fetch: (req) => {
							if (!obj.hub) throw new Error("Missing hub");
							return runEffect(obj.hub.handleFetch(req));
						},
					};
				},
				jurisdiction() {
					return {
						getByName(name) {
							const obj = getHubObj(euHubs, name);
							return {
								fetch: (req) => {
									if (!obj.hub) throw new Error("Missing eu hub");
									return runEffect(obj.hub.handleFetch(req));
								},
							};
						},
					};
				},
			},
			SHARD: {
				getByName(name) {
					return { fetch: (req) => getShard(name).fetch(req) };
				},
			},
			GATEWAY: {
				getByName(name) {
					let g = gateways.get(name);
					if (!g) {
						g = new ChannelGatewayObject(makeSqliteDO(name).cfState, {
							HUB_MASTER_KEY: hubMasterKey,
							HOOK_URL_KEY: hookUrlKey,
							BLOBS: blobs,
						});
						gateways.set(name, g);
					}
					return { fetch: (req) => g.fetch(req) };
				},
			},
		};

		const runFetch = (req: Request, customEnv: ControlWorkerEnv = env) =>
			runEffect(handleControlFetch(req, customEnv));

		const dpopFor = (
			kp: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
			accessToken?: string,
		) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: kp.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					kp.privateKey,
				),
			);

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://api.hudson.example",
				rpId: "api.hudson.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
					sig: adminSig.jwk,
					kx: adminKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "genesis",
				},
			},
			adminSig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/register", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ entries: [genesis] }),
					}),
				)
			).status,
		).toBe(201);

		const hostASig = p256Keygen();
		const hostAKx = p256Keygen();
		const hostAId = hostIdFromSigningKey(hostASig.jwk);
		const hostAPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const addHostA = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostAPrinId,
					kind: "host",
					role: "host",
					hostId: hostAId,
					name: "Host A",
					sig: hostASig.jwk,
					kx: hostAKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hostBSig = p256Keygen();
		const hostBKx = p256Keygen();
		const hostBId = hostIdFromSigningKey(hostBSig.jwk);
		const hostBPrinId = "p_cccccccccccccccccccc";
		const addHostB = signMembershipEntry(
			createNextMembershipEntry(addHostA, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostBPrinId,
					kind: "host",
					role: "host",
					hostId: hostBId,
					name: "Host B",
					sig: hostBSig.jwk,
					kx: hostBKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);

		const hubObj = getHubObj(defaultHubs, accountId);
		if (!hubObj.hub) throw new Error("Missing hub");
		await runEffect(
			hubObj.hub.account.membership.appendEntries({ accountId, entries: [addHostA, addHostB] }),
		);

		const issueTok = async (sig: ReturnType<typeof p256Keygen>, principal: string) => {
			const tokUrl = "https://api.hudson.example/v1/token";
			const res = await runFetch(
				new Request(tokUrl, {
					method: "POST",
					headers: { "content-type": "application/json", dpop: await dpopFor(sig, "POST", tokUrl) },
					body: JSON.stringify({ account: accountId, principal }),
				}),
			);
			expect(res.status).toBe(200);
			return ((await res.json()) as { readonly access_token: string }).access_token;
		};
		const adminTok = await issueTok(adminSig, adminId);
		const hostATok = await issueTok(hostASig, hostAPrinId);
		const hostBTok = await issueTok(hostBSig, hostBPrinId);

		const chBindUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings`;
		const bindingId = "bnd_rekey_p1_5";
		expect(
			(
				await runFetch(
					new Request(chBindUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${adminTok}`,
							dpop: await dpopFor(adminSig, "POST", chBindUrl, adminTok),
						},
						body: JSON.stringify({
							bindingId,
							platform: "telegram",
							hostId: hostAId,
							credentials: { botToken: "bot-rk", webhookSecret: "sec-rk-1" },
						}),
					}),
				)
			).status,
		).toBe(201);

		const linkIdUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/identities`;
		expect(
			(
				await runFetch(
					new Request(linkIdUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${adminTok}`,
							dpop: await dpopFor(adminSig, "POST", linkIdUrl, adminTok),
						},
						body: JSON.stringify({ platformUserId: "9001", principalKind: "owner" }),
					}),
				)
			).status,
		).toBe(201);

		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/ch/${bindingId}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": "sec-rk-1",
						},
						body: JSON.stringify({
							update_id: 501,
							message: {
								message_id: 1,
								date: nowSec,
								chat: { id: 9001, type: "private" },
								from: { id: 9001, is_bot: false, first_name: "Owner" },
								text: "Sealed for Host A",
							},
						}),
					}),
				)
			).status,
		).toBe(200);

		const flushUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/offers/flush`;
		const flushA = (await (
			await runFetch(
				new Request(flushUrl, {
					method: "POST",
					headers: {
						authorization: `DPoP ${hostATok}`,
						dpop: await dpopFor(hostASig, "POST", flushUrl, hostATok),
					},
				}),
			)
		).json()) as {
			readonly offers: readonly { readonly burstId: string; readonly offer: string }[];
		};
		expect(flushA.offers.length).toBe(1);
		const openedByA = await runEffect(
			openChannelOffer({
				bytes: base64UrlDecode(flushA.offers[0]?.offer ?? ""),
				accountId,
				resolveInboundKey: () => Effect.succeed(hostAKx.privateKey),
			}),
		);
		expect(openedByA.text).toBe("Sealed for Host A");
		const ackAUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/offers/${flushA.offers[0]?.burstId}/ack`;
		expect(
			(
				await runFetch(
					new Request(ackAUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${hostATok}`,
							dpop: await dpopFor(hostASig, "POST", ackAUrl, hostATok),
						},
						body: JSON.stringify({ hostId: hostAId, state: "consumed" }),
					}),
				)
			).status,
		).toBe(200);

		const epochUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/epoch`;
		const rogueTakeover = await runFetch(
			new Request(epochUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${hostBTok}`,
					dpop: await dpopFor(hostBSig, "POST", epochUrl, hostBTok),
				},
				body: JSON.stringify({ hostId: hostBId, epoch: 2, state: "settled" }),
			}),
		);
		expect(rogueTakeover.status).toBe(403);

		const rogueBrick = await runFetch(
			new Request(epochUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${hostATok}`,
					dpop: await dpopFor(hostASig, "POST", epochUrl, hostATok),
				},
				body: JSON.stringify({ hostId: hostAId, epoch: 999999, state: "settled" }),
			}),
		);
		expect(rogueBrick.status).toBe(403);

		await runEffect(
			hubObj.hub.account.placement.seedPlacement({
				threadId: "thr_chief_home",
				hostId: hostAId,
				epoch: 1,
				targetKey: "account",
			}),
		);
		await runEffect(
			hubObj.hub.account.placement.transitionPlacement({
				threadId: "thr_chief_home",
				expectedEpoch: 1,
				action: "retarget",
				targetHostId: hostBId,
			}),
		);

		const backedMoveRes = await runFetch(
			new Request(epochUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${hostBTok}`,
					dpop: await dpopFor(hostBSig, "POST", epochUrl, hostBTok),
				},
				body: JSON.stringify({
					hostId: hostBId,
					epoch: 2,
					state: "settled",
					threadId: "thr_chief_home",
				}),
			}),
		);
		expect(backedMoveRes.status).toBe(200);

		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/ch/${bindingId}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": "sec-rk-1",
						},
						body: JSON.stringify({
							update_id: 502,
							message: {
								message_id: 2,
								date: nowSec + 5,
								chat: { id: 9001, type: "private" },
								from: { id: 9001, is_bot: false, first_name: "Owner" },
								text: "Sealed for Host B after re-key",
							},
						}),
					}),
				)
			).status,
		).toBe(200);

		const flushB = (await (
			await runFetch(
				new Request(flushUrl, {
					method: "POST",
					headers: {
						authorization: `DPoP ${hostBTok}`,
						dpop: await dpopFor(hostBSig, "POST", flushUrl, hostBTok),
					},
				}),
			)
		).json()) as { readonly offers: readonly { readonly offer: string }[] };
		expect(flushB.offers.length).toBe(1);
		const offerBBytes = base64UrlDecode(flushB.offers[0]?.offer ?? "");
		const oldHostOpen = await runEffect(
			openChannelOffer({
				bytes: offerBBytes,
				accountId,
				resolveInboundKey: () => Effect.succeed(hostAKx.privateKey),
			}).pipe(Effect.result),
		);
		expect(oldHostOpen._tag).toBe("Failure");
		const newHostOpen = await runEffect(
			openChannelOffer({
				bytes: offerBBytes,
				accountId,
				resolveInboundKey: () => Effect.succeed(hostBKx.privateKey),
			}),
		);
		expect(newHostOpen.epoch).toBe(2);
		expect(newHostOpen.text).toBe("Sealed for Host B after re-key");

		const eventsUrl = `https://api.hudson.example/v1/accounts/${accountId}/events`;
		const emailHookRes = await runFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${adminTok}`,
					dpop: await dpopFor(adminSig, "POST", eventsUrl, adminTok),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000501",
					sourceId: "src_01J00000000000000000000501",
					targetId: "account",
					hostId: hostAId,
					provider: "email",
					emailSlug: "r4-alerts",
				}),
			}),
		);
		expect(emailHookRes.status).toBe(201);
		const emailHook = (await emailHookRes.json()) as { readonly emailAddress: string };

		let emailRej: string | undefined;
		const emailMime = new TextEncoder().encode(
			"From: ci@example.com\r\nSubject: Build green\r\n\r\nAll integration checks passed",
		);
		await runEffect(
			handleControlEmail(
				{
					from: "ci@example.com",
					to: emailHook.emailAddress,
					headers: new Headers(),
					rawSize: emailMime.byteLength,
					raw: new ReadableStream({
						start(c) {
							c.enqueue(emailMime);
							c.close();
						},
					}),
					setReject(reason) {
						emailRej = reason;
					},
				},
				env,
			),
		);
		expect(emailRej).toBeUndefined();

		const otlpHookRes = await runFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${adminTok}`,
					dpop: await dpopFor(adminSig, "POST", eventsUrl, adminTok),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000502",
					sourceId: "src_01J00000000000000000000502",
					targetId: "account",
					hostId: hostAId,
					provider: "otlp",
					config: { secret: "otlp-e2e-tok-1" },
				}),
			}),
		);
		expect(otlpHookRes.status).toBe(201);
		const otlpHook = (await otlpHookRes.json()) as { readonly token: string };

		const otlpSend = await runFetch(
			new Request(`https://api.hudson.example/h/${otlpHook.token}/v1/logs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer otlp-e2e-tok-1",
				},
				body: JSON.stringify({
					resourceLogs: [
						{
							resource: { attributes: [{ key: "service.name", value: { stringValue: "worker" } }] },
							scopeLogs: [
								{
									logRecords: [
										{
											severityNumber: 17,
											body: { stringValue: "P".repeat(R11_OFFLOAD_THRESHOLD_BYTES + 1024) },
										},
									],
								},
							],
						},
					],
				}),
			}),
		);
		expect(otlpSend.status).toBe(202);

		const offersUrl = `https://api.hudson.example/v1/accounts/${accountId}/events/offers?host=${hostAId}&limit=10`;
		const e2eOffers = (await (
			await runFetch(
				new Request(offersUrl, {
					method: "GET",
					headers: {
						authorization: `DPoP ${hostATok}`,
						dpop: await dpopFor(hostASig, "GET", offersUrl, hostATok),
					},
				}),
			)
		).json()) as {
			readonly offers: readonly {
				readonly eventId: string;
				readonly sourceId: string;
				readonly r2Key?: string;
			}[];
		};
		expect(e2eOffers.offers.length).toBe(2);
		const e2eEmail = e2eOffers.offers.find((o) => o.sourceId === "src_01J00000000000000000000501");
		const e2eOtlp = e2eOffers.offers.find((o) => o.sourceId === "src_01J00000000000000000000502");
		expect(e2eEmail).toBeDefined();
		expect(e2eOtlp?.r2Key).toBeTruthy();
		if (!e2eEmail || !e2eOtlp?.r2Key) throw new Error("Expected email and R2 OTLP offers");
		expect(await blobs.head(e2eOtlp.r2Key)).not.toBeNull();

		const nackUrl = `https://api.hudson.example/v1/accounts/${accountId}/events/offers/nack`;
		expect(
			(
				await runFetch(
					new Request(nackUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${hostBTok}`,
							dpop: await dpopFor(hostBSig, "POST", nackUrl, hostBTok),
						},
						body: JSON.stringify({
							hostId: hostAId,
							items: [{ eventId: e2eEmail.eventId, retryAfterMs: 30_000 }],
						}),
					}),
				)
			).status,
		).toBe(403);
		expect(
			(
				await runFetch(
					new Request(nackUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${hostATok}`,
							dpop: await dpopFor(hostASig, "POST", nackUrl, hostATok),
						},
						body: JSON.stringify({
							hostId: hostAId,
							items: [{ eventId: e2eEmail.eventId, retryAfterMs: 30_000 }],
						}),
					}),
				)
			).status,
		).toBe(200);

		const ackUrl = `https://api.hudson.example/v1/accounts/${accountId}/events/offers/ack`;
		expect(
			(
				await runFetch(
					new Request(ackUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${hostATok}`,
							dpop: await dpopFor(hostASig, "POST", ackUrl, hostATok),
						},
						body: JSON.stringify({ hostId: hostAId, eventIds: [e2eOtlp.eventId] }),
					}),
				)
			).status,
		).toBe(200);
		expect(await blobs.head(e2eOtlp.r2Key)).toBeNull();

		const discOpts = (await (
			await runFetch(
				new Request("https://api.hudson.example/v1/passkeys/discover", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ discover: true }),
				}),
			)
		).json()) as { readonly challenge: string };
		const ghostAccountId = "acct_yyyyyyyyyyyyyyyyyyyyyyyyyy";
		const hubCountBeforePasskey = defaultHubs.size + euHubs.size;
		const ghostVerifyRes = await runFetch(
			new Request("https://api.hudson.example/v1/passkeys/discover/verify", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					challenge: discOpts.challenge,
					credId: "cred_ghost",
					assertion: {
						id: "cred_ghost",
						response: {
							authenticatorData: base64UrlEncode(new Uint8Array(37)),
							clientDataJSON: base64UrlEncode(new TextEncoder().encode("{}")),
							signature: base64UrlEncode(new Uint8Array(64)),
							userHandle: base64UrlEncode(new TextEncoder().encode(ghostAccountId)),
						},
					},
				}),
			}),
		);
		expect(ghostVerifyRes.status).toBe(403);
		expect(defaultHubs.has(ghostAccountId)).toBe(false);
		expect(euHubs.has(ghostAccountId)).toBe(false);
		expect(defaultHubs.size + euHubs.size).toBe(hubCountBeforePasskey);

		const rlCounts = new Map<string, number>();
		const makeLimiter = (maxPerKey: number) => ({
			async limit({ key }: { readonly key: string }) {
				const next = (rlCounts.get(key) ?? 0) + 1;
				rlCounts.set(key, next);
				return { success: next <= maxPerKey };
			},
		});
		const rlEnv: ControlWorkerEnv = {
			...env,
			AUTH_LIMIT: makeLimiter(2),
			HOOK_LIMIT: makeLimiter(2),
		};

		for (let i = 0; i < 2; i++) {
			expect(
				(
					await runFetch(
						new Request("https://api.hudson.example/v1/passkeys/discover", {
							method: "POST",
							headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
							body: JSON.stringify({ discover: true }),
						}),
						rlEnv,
					)
				).status,
			).toBe(200);
		}
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/passkeys/discover", {
						method: "POST",
						headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
						body: JSON.stringify({ discover: true }),
					}),
					rlEnv,
				)
			).status,
		).toBe(429);

		for (let i = 0; i < 2; i++) {
			expect(
				(
					await runFetch(
						new Request("https://api.hudson.example/v1/oauth/callback?code=c1", {
							headers: { "CF-Connecting-IP": "198.51.100.20" },
						}),
						rlEnv,
					)
				).status,
			).toBe(200);
		}
		expect(
			(
				await runFetch(
					new Request("https://api.hudson.example/v1/oauth/callback?code=c3", {
						headers: { "CF-Connecting-IP": "198.51.100.20" },
					}),
					rlEnv,
				)
			).status,
		).toBe(429);

		for (let i = 0; i < 64; i++) {
			const stateParam = base64UrlEncode(
				new TextEncoder().encode(
					JSON.stringify({ account: accountId, host: hostAId, state: `cap-${i}` }),
				),
			);
			const cbRes = await runFetch(
				new Request(`https://api.hudson.example/v1/oauth/callback?code=ok&state=${stateParam}`),
			);
			expect(cbRes.status).toBe(200);
		}
		const state65 = base64UrlEncode(
			new TextEncoder().encode(
				JSON.stringify({ account: accountId, host: hostAId, state: "cap-65" }),
			),
		);
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/v1/oauth/callback?code=ok&state=${state65}`),
				)
			).status,
		).toBe(429);

		const hookARes = await runFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${adminTok}`,
					dpop: await dpopFor(adminSig, "POST", eventsUrl, adminTok),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000511",
					sourceId: "src_01J00000000000000000000511",
					targetId: "account",
					hostId: hostAId,
					provider: "token",
					verificationMode: "host",
				}),
			}),
		);
		const hookBRes = await runFetch(
			new Request(eventsUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${adminTok}`,
					dpop: await dpopFor(adminSig, "POST", eventsUrl, adminTok),
				},
				body: JSON.stringify({
					hookId: "hk_01J00000000000000000000512",
					sourceId: "src_01J00000000000000000000512",
					targetId: "account",
					hostId: hostAId,
					provider: "token",
					verificationMode: "host",
				}),
			}),
		);
		const hookA = (await hookARes.json()) as { readonly hookUrl: string };
		const hookB = (await hookBRes.json()) as { readonly hookUrl: string };
		const sharedIp = "203.0.113.77";
		expect(
			(
				await runFetch(
					new Request(hookA.hookUrl, {
						method: "POST",
						headers: { "CF-Connecting-IP": sharedIp },
						body: "1",
					}),
					rlEnv,
				)
			).status,
		).toBe(202);
		expect(
			(
				await runFetch(
					new Request(hookA.hookUrl, {
						method: "POST",
						headers: { "CF-Connecting-IP": sharedIp },
						body: "2",
					}),
					rlEnv,
				)
			).status,
		).toBe(202);
		expect(
			(
				await runFetch(
					new Request(hookA.hookUrl, {
						method: "POST",
						headers: { "CF-Connecting-IP": sharedIp },
						body: "3",
					}),
					rlEnv,
				)
			).status,
		).toBe(429);
		expect(
			(
				await runFetch(
					new Request(hookB.hookUrl, {
						method: "POST",
						headers: { "CF-Connecting-IP": sharedIp },
						body: "healthy-tenant",
					}),
					rlEnv,
				)
			).status,
		).toBe(202);

		const bindingB = "bnd_rl_isolated_b";
		expect(
			(
				await runFetch(
					new Request(chBindUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${adminTok}`,
							dpop: await dpopFor(adminSig, "POST", chBindUrl, adminTok),
						},
						body: JSON.stringify({
							bindingId: bindingB,
							platform: "telegram",
							hostId: hostAId,
							credentials: { botToken: "bot-b", webhookSecret: "sec-b" },
						}),
					}),
				)
			).status,
		).toBe(201);
		for (let i = 0; i < 2; i++) {
			await runFetch(
				new Request(`https://api.hudson.example/ch/${bindingId}`, {
					method: "POST",
					headers: { "CF-Connecting-IP": sharedIp },
					body: "{}",
				}),
				rlEnv,
			);
		}
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/ch/${bindingId}`, {
						method: "POST",
						headers: { "CF-Connecting-IP": sharedIp },
						body: "{}",
					}),
					rlEnv,
				)
			).status,
		).toBe(429);
		expect(
			(
				await runFetch(
					new Request(`https://api.hudson.example/ch/${bindingB}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"CF-Connecting-IP": sharedIp,
							"x-telegram-bot-api-secret-token": "sec-b",
						},
						body: JSON.stringify({ update_id: 999 }),
					}),
					rlEnv,
				)
			).status,
		).toBe(200);
	});

	test("9. Plan 015 edge-to-hub E2E: non-loopback WEBPUSH_TEST_ORIGIN ignored, WebPush SSRF, sub_id ownership, GET /push scoping, and events/key-wraps authz", async () => {
		const clock = new TestClock(1_760_700_000_000);
		const nowSec = Math.floor(clock.nowMs / 1000);
		const secret = await generateSigningKeySecret();
		const blobs = makeMemoryR2Bucket();
		const hubMasterKey = "hub-master-015-secret-at-least-32-bytes";
		const hookUrlKey = "hook-url-015-secret-at-least-32-bytes-long";
		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const makeWorkerHarness = (webpushTestOrigin?: string) => {
			const hubs = new Map<string, AccountHubObject>();
			const shards = new Map<string, IngestShardObject>();
			const getHub = (name: string) => {
				let obj = hubs.get(name);
				if (!obj) {
					obj = new AccountHubObject(makeSqliteDO(name).cfState, {
						HUB_MASTER_KEY: hubMasterKey,
						HOOK_URL_KEY: hookUrlKey,
						BLOBS: blobs,
						...(webpushTestOrigin !== undefined ? { WEBPUSH_TEST_ORIGIN: webpushTestOrigin } : {}),
					});
					hubs.set(name, obj);
				}
				return obj;
			};
			const env: ControlWorkerEnv = {
				ACCOUNT_CREATION: "open",
				TOKEN_SIGNING_KEY: secret,
				TICKET_KEY: "ticket-015-secret-at-least-32-bytes-long",
				HUB_MASTER_KEY: hubMasterKey,
				HOOK_URL_KEY: hookUrlKey,
				DEPLOYMENT_ORIGIN: "https://api.hudson.example",
				APPS_ORIGIN: "https://hudson-sandbox.net",
				BLOBS: blobs,
				HUB: {
					getByName(name) {
						const obj = getHub(name);
						return {
							fetch: (req) => {
								if (!obj.hub) throw new Error("Missing hub");
								return runEffect(obj.hub.handleFetch(req));
							},
						};
					},
				},
				SHARD: {
					getByName(name) {
						let s = shards.get(name);
						if (!s) {
							s = new IngestShardObject(makeSqliteDO(name).cfState, {
								HUB_MASTER_KEY: hubMasterKey,
								HOOK_URL_KEY: hookUrlKey,
								BLOBS: blobs,
							});
							shards.set(name, s);
						}
						return { fetch: (req) => s.fetch(req) };
					},
				},
			};
			return { env, getHub };
		};

		const dpopFor = (
			kp: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
			accessToken?: string,
		) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: kp.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					kp.privateKey,
				),
			);

		for (const badOrigin of [
			"http://169.254.169.254:80",
			"https://169.254.169.254",
			"http://127.0.0.1",
			"http://127.0.0.1:8080/evil",
			"http://user:pass@127.0.0.1:8080",
		]) {
			const { env } = makeWorkerHarness(badOrigin);
			const adminSig = p256Keygen();
			const adminKx = p256Keygen();
			const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
			const genesis = createGenesisEntry(
				{
					origin: "https://api.hudson.example",
					rpId: "api.hudson.example",
					device: {
						principalId: adminId,
						kind: "device",
						role: "admin",
						name: "Admin",
						sig: adminSig.jwk,
						kx: adminKx.jwk,
						nx: base64UrlEncode(randomBytes(32)),
						capabilities: [],
						notAfter: null,
						via: "genesis",
					},
				},
				adminSig.privateKey,
				nowSec,
			);
			const accountId = accountIdFromGenesis(genesis);
			expect(
				(
					await runEffect(
						handleControlFetch(
							new Request("https://api.hudson.example/v1/register", {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ entries: [genesis] }),
							}),
							env,
						),
					)
				).status,
			).toBe(201);
			const tokUrl = "https://api.hudson.example/v1/token";
			const tokRes = await runEffect(
				handleControlFetch(
					new Request(tokUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: await dpopFor(adminSig, "POST", tokUrl),
						},
						body: JSON.stringify({ account: accountId, principal: adminId }),
					}),
					env,
				),
			);
			const token = ((await tokRes.json()) as { readonly access_token: string }).access_token;
			const pushUrl = `https://api.hudson.example/v1/accounts/${accountId}/push`;
			const probeRes = await runEffect(
				handleControlFetch(
					new Request(pushUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `DPoP ${token}`,
							dpop: await dpopFor(adminSig, "POST", pushUrl, token),
						},
						body: JSON.stringify({
							subId: "sub_bad_origin",
							transport: "webpush",
							endpoint: `${badOrigin
								.split("@")
								.pop()
								?.replace(/\/evil$/u, "")}/wp`,
							keys: {},
						}),
					}),
					env,
				),
			);
			expect(probeRes.status, badOrigin).toBe(400);
		}

		const { env, getHub } = makeWorkerHarness("http://127.0.0.1:41234");
		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://api.hudson.example",
				rpId: "api.hudson.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
					sig: adminSig.jwk,
					kx: adminKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "genesis",
				},
			},
			adminSig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);
		expect(
			(
				await runEffect(
					handleControlFetch(
						new Request("https://api.hudson.example/v1/register", {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ entries: [genesis] }),
						}),
						env,
					),
				)
			).status,
		).toBe(201);

		const hostASig = p256Keygen();
		const hostAKx = p256Keygen();
		const hostAId = hostIdFromSigningKey(hostASig.jwk);
		const hostAPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const addHostA = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostAPrinId,
					kind: "host",
					role: "host",
					hostId: hostAId,
					name: "Host A",
					sig: hostASig.jwk,
					kx: hostAKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);
		const hostBSig = p256Keygen();
		const hostBKx = p256Keygen();
		const hostBId = hostIdFromSigningKey(hostBSig.jwk);
		const hostBPrinId = "p_cccccccccccccccccccc";
		const addHostB = signMembershipEntry(
			createNextMembershipEntry(addHostA, {
				ts: nowSec + 2,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostBPrinId,
					kind: "host",
					role: "host",
					hostId: hostBId,
					name: "Host B",
					sig: hostBSig.jwk,
					kx: hostBKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			adminSig.privateKey,
		);
		const hubObj = getHub(accountId);
		if (!hubObj.hub) throw new Error("Missing hub");
		await runEffect(
			hubObj.hub.account.membership.appendEntries({ accountId, entries: [addHostA, addHostB] }),
		);

		const issueTok = async (sig: ReturnType<typeof p256Keygen>, principal: string) => {
			const tokUrl = "https://api.hudson.example/v1/token";
			const res = await runEffect(
				handleControlFetch(
					new Request(tokUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							dpop: await dpopFor(sig, "POST", tokUrl),
						},
						body: JSON.stringify({ account: accountId, principal }),
					}),
					env,
				),
			);
			return ((await res.json()) as { readonly access_token: string }).access_token;
		};
		const adminTok = await issueTok(adminSig, adminId);
		const hostATok = await issueTok(hostASig, hostAPrinId);
		const hostBTok = await issueTok(hostBSig, hostBPrinId);

		const pushUrl = `https://api.hudson.example/v1/accounts/${accountId}/push`;
		expect(
			(
				await runEffect(
					handleControlFetch(
						new Request(pushUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `DPoP ${adminTok}`,
								dpop: await dpopFor(adminSig, "POST", pushUrl, adminTok),
							},
							body: JSON.stringify({
								subId: "sub_edge_admin",
								transport: "webpush",
								endpoint: "http://127.0.0.1:41234/wp/admin",
								keys: {},
							}),
						}),
						env,
					),
				)
			).status,
		).toBe(200);

		expect(
			(
				await runEffect(
					handleControlFetch(
						new Request(pushUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `DPoP ${hostATok}`,
								dpop: await dpopFor(hostASig, "POST", pushUrl, hostATok),
							},
							body: JSON.stringify({
								subId: "sub_edge_admin",
								transport: "webpush",
								endpoint: "http://127.0.0.1:41234/wp/hijack",
								keys: {},
							}),
						}),
						env,
					),
				)
			).status,
		).toBe(403);

		const hostAList = await runEffect(
			handleControlFetch(
				new Request(pushUrl, {
					method: "GET",
					headers: {
						authorization: `DPoP ${hostATok}`,
						dpop: await dpopFor(hostASig, "GET", pushUrl, hostATok),
					},
				}),
				env,
			),
		);
		expect(hostAList.status).toBe(200);
		expect(
			((await hostAList.json()) as { readonly subscriptions: readonly unknown[] }).subscriptions,
		).toEqual([]);

		const eventsUrl = `https://api.hudson.example/v1/accounts/${accountId}/events`;
		expect(
			(
				await runEffect(
					handleControlFetch(
						new Request(eventsUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `DPoP ${hostATok}`,
								dpop: await dpopFor(hostASig, "POST", eventsUrl, hostATok),
							},
							body: JSON.stringify({
								hookId: "hk_01J00000000000000000000701",
								sourceId: "src_01J00000000000000000000701",
								targetId: "account",
								hostId: hostAId,
								provider: "github",
							}),
						}),
						env,
					),
				)
			).status,
		).toBe(201);

		expect(
			(
				await runEffect(
					handleControlFetch(
						new Request(`${eventsUrl}/hk_01J00000000000000000000701`, {
							method: "DELETE",
							headers: {
								authorization: `DPoP ${hostBTok}`,
								dpop: await dpopFor(
									hostBSig,
									"DELETE",
									`${eventsUrl}/hk_01J00000000000000000000701`,
									hostBTok,
								),
							},
						}),
						env,
					),
				)
			).status,
		).toBe(403);
	});

	test("10. Plan 022: ROOM_INGRESS strips spoofed headers, canonicalizes paths, and apps-sandbox drops allow-same-origin with origin-bound postMessage", async () => {
		const clock = new TestClock(1_760_800_000_000);
		const secret = await generateSigningKeySecret();
		const { env: baseEnv } = makeFixtureEnv(secret, clock);
		const forwarded: { url: string; headers: Headers; body: string }[] = [];
		const roomHost = `r-${"a".repeat(48)}.rooms.hudson.test`;
		const env: ControlWorkerEnv = {
			...baseEnv,
			ROOM_ZONE_ORIGIN: "https://rooms.hudson.test",
			ROOM_INGRESS: {
				fetch: async (req) => {
					forwarded.push({
						url: req.url,
						headers: new Headers(req.headers),
						body: req.method === "POST" ? await req.text() : "",
					});
					return Response.json({ ok: true }, { status: 200 });
				},
			},
		};
		const runFetch = (req: Request) =>
			Effect.runPromise(handleControlFetch(req, env).pipe(Effect.provide(clock.layer())));

		const okRes = await runFetch(
			new Request(`https://${roomHost}/room//a/../info`, {
				method: "GET",
				headers: {
					"x-hudson-account": "acct_spoofed",
					"x-hudson-principal": "p_spoofed",
					"x-hudson-proof": '{"spoof":1}',
					"x-hudson-room-public": "1",
					cookie: "sid=spoof",
					authorization: "DPoP spoof-dpop",
					dpop: "spoof",
					"hudson-invite": "spoof",
					"cf-access-jwt-assertion": "jwt.spoof.sig",
					accept: "application/json",
				},
			}),
		);
		expect(okRes.status).toBe(200);
		expect(forwarded.length).toBe(1);
		const firstForwarded = forwarded[0];
		if (!firstForwarded) throw new Error("Expected forwarded request");
		expect(new URL(firstForwarded.url).pathname).toBe("/room/info");
		expect(firstForwarded.headers.get("x-hudson-room-origin")).toBe(`https://${roomHost}`);
		expect(firstForwarded.headers.has("x-hudson-account")).toBe(false);
		expect(firstForwarded.headers.has("x-hudson-principal")).toBe(false);
		expect(firstForwarded.headers.has("x-hudson-proof")).toBe(false);
		expect(firstForwarded.headers.has("x-hudson-room-public")).toBe(false);
		expect(firstForwarded.headers.has("cookie")).toBe(false);
		expect(firstForwarded.headers.has("authorization")).toBe(false);
		expect(firstForwarded.headers.has("dpop")).toBe(false);
		expect(firstForwarded.headers.has("hudson-invite")).toBe(false);
		expect(firstForwarded.headers.has("cf-access-jwt-assertion")).toBe(false);
		expect(firstForwarded.headers.get("accept")).toBe("application/json");

		const bearerRes = await runFetch(
			new Request(`https://${roomHost}/room/info`, {
				method: "GET",
				headers: {
					authorization: "Bearer roomtoken.sig123",
					"x-hudson-room-public": "0",
				},
			}),
		);
		expect(bearerRes.status).toBe(200);
		expect(forwarded[1]?.headers.get("authorization")).toBe("Bearer roomtoken.sig123");
		expect(forwarded[1]?.headers.has("x-hudson-room-public")).toBe(false);

		for (const badBootstrapPath of [
			"/room/bootstrap",
			"/room/%62ootstrap",
			"/room//bootstrap",
			"/room/./bootstrap",
			"/room/x/../bootstrap",
			"/room/%2fbootstrap",
			"/room/bootstrap/extra",
		]) {
			const res = await runFetch(new Request(`https://${roomHost}${badBootstrapPath}`));
			expect(res.status).toBe(403);
		}
		for (const malformedPath of ["/room/%zz", "/room/a%00b", "/room/a%5cb"]) {
			const res = await runFetch(new Request(`https://${roomHost}${malformedPath}`));
			expect(res.status).toBe(400);
		}
		expect(forwarded.length).toBe(2);

		const sandboxEnv = {
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
		};
		const frameHtml = appsSandboxWorker.fetch(
			new Request("https://hudson-sandbox.net/html-frame.html"),
			sandboxEnv,
		);
		const csp = frameHtml.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("sandbox allow-scripts");
		expect(csp).not.toContain("allow-same-origin");
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("frame-ancestors https://api.hudson.example");

		const frameJs = await appsSandboxWorker
			.fetch(new Request("https://hudson-sandbox.net/html-frame.js"), sandboxEnv)
			.text();
		expect(frameJs).toContain('var PARENT_ORIGIN="https://api.hudson.example"');
		expect(frameJs).toContain("ev.origin!==PARENT_ORIGIN");
		expect(frameJs).toContain("postMessage(payload,PARENT_ORIGIN)");
		expect(frameJs).not.toContain('postMessage(payload,"*")');
		for (const tag of ["STYLE", "TEMPLATE", "SVG", "FOREIGNOBJECT", "MATH", "FRAME"]) {
			expect(frameJs).toContain(`"${tag}"`);
		}
		expect(frameJs).toContain("formaction");
		expect(frameJs).toContain("srcdoc");
		expect(frameJs).toContain("Object.getOwnPropertyDescriptor");
		expect(frameJs).toContain("isSafeNavUrl");
		expect(frameJs).toContain("isSafeSrcUrl");
		expect(frameJs).not.toContain("unsafeProto");
	});

	test("11. Plan 029: ChannelGatewayObject preserves earliest alarm across webhook intake and offer polls and rejects on transient alarm storage errors", async () => {
		const clock = new TestClock(1_760_900_000_000);
		const secret = await generateSigningKeySecret();
		const hubMasterKey = "hub-master-plan029-at-least-32-bytes-long";
		const hookUrlKey = "hook-url-plan029-at-least-32-bytes-long";
		const blobs = makeMemoryR2Bucket();
		const defaultHubs = new Map<string, AccountHubObject>();
		const defaultHubDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const defaultGateways = new Map<string, ChannelGatewayObject>();
		const defaultGwDbs = new Map<string, ReturnType<typeof makeSqliteDO>>();
		const shards = new Map<string, IngestShardObject>();
		let failGatewayTxOnCall: number | null = null;
		let gatewayTxCalls = 0;

		const runEffect = <A, E>(eff: Effect.Effect<A, E>) =>
			Effect.runPromise(eff.pipe(Effect.provide(clock.layer())));

		const getHubObj = (name: string) => {
			let obj = defaultHubs.get(name);
			if (!obj) {
				const sqliteDo = defaultHubDbs.get(name) ?? makeSqliteDO(name);
				defaultHubDbs.set(name, sqliteDo);
				obj = new AccountHubObject(sqliteDo.cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
					WEB_SOCKET_PAIR_FACTORY: makeInMemoryWebSocketPair,
				});
				defaultHubs.set(name, obj);
			}
			return obj;
		};

		const getShard = (name: string) => {
			let s = shards.get(name);
			if (!s) {
				s = new IngestShardObject(makeSqliteDO(name).cfState, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, s);
			}
			return s;
		};

		const env: ControlWorkerEnv = {
			ACCOUNT_CREATION: "open",
			TOKEN_SIGNING_KEY: secret,
			TICKET_KEY: "ticket-plan029-at-least-32-bytes-long",
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			DEPLOYMENT_ORIGIN: "https://api.hudson.example",
			APPS_ORIGIN: "https://hudson-sandbox.net",
			BLOBS: blobs,
			HUB: {
				getByName(name) {
					const obj = getHubObj(name);
					return {
						fetch: (req) => {
							if (!obj.hub) throw new Error("Missing hub");
							return runEffect(obj.hub.handleFetch(req));
						},
					};
				},
			},
			SHARD: {
				getByName(name) {
					return { fetch: (req) => getShard(name).fetch(req) };
				},
			},
			GATEWAY: {
				getByName(name) {
					let g = defaultGateways.get(name);
					if (!g) {
						const baseDo = makeSqliteDO(name);
						const origTx = baseDo.storage.transactionSync.bind(baseDo.storage);
						const wrappedStorage: typeof baseDo.storage = {
							...baseDo.storage,
							transactionSync<T>(fn: () => T): T {
								gatewayTxCalls += 1;
								if (failGatewayTxOnCall !== null) {
									failGatewayTxOnCall -= 1;
									if (failGatewayTxOnCall === 0) {
										failGatewayTxOnCall = null;
										throw new Error("transient sqlite alarm error");
									}
								}
								return origTx(fn);
							},
						};
						const wrappedDo: ReturnType<typeof makeSqliteDO> = {
							...baseDo,
							storage: wrappedStorage,
							cfState: {
								...baseDo.cfState,
								storage: wrappedStorage,
							},
						};
						defaultGwDbs.set(name, wrappedDo);
						g = new ChannelGatewayObject(wrappedDo.cfState, {
							HUB_MASTER_KEY: hubMasterKey,
							HOOK_URL_KEY: hookUrlKey,
							BLOBS: blobs,
						});
						defaultGateways.set(name, g);
					}
					return { fetch: (req) => g.fetch(req) };
				},
			},
		};

		const runFetch = (req: Request) => runEffect(handleControlFetch(req, env));
		const dpopFor = (
			kp: ReturnType<typeof p256Keygen>,
			method: string,
			url: string,
			accessToken?: string,
		) =>
			runEffect(
				createDpopProof(
					{
						request: { method, url },
						publicKey: kp.jwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					kp.privateKey,
				),
			);

		const nowSec = Math.floor(1_760_900_000_000 / 1000);
		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const adminId = "p_aaaaaaaaaaaaaaaaaaaa";
		const genesis = createGenesisEntry(
			{
				origin: "https://api.hudson.example",
				rpId: "api.hudson.example",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "Admin",
					sig: adminSig.jwk,
					kx: adminKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "genesis",
				},
			},
			adminSig.privateKey,
			nowSec,
		);
		const accountId = accountIdFromGenesis(genesis);
		const regRes = await runFetch(
			new Request("https://api.hudson.example/v1/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ entries: [genesis] }),
			}),
		);
		expect(regRes.status).toBe(201);

		const hostSig = p256Keygen();
		const hostKx = p256Keygen();
		const hostId = hostIdFromSigningKey(hostSig.jwk);
		const hostPrinId = "p_bbbbbbbbbbbbbbbbbbbb";
		const addHost = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
				body: {
					principalId: hostPrinId,
					kind: "host",
					role: "host",
					name: "Plan 029 Host",
					sig: hostSig.jwk,
					kx: hostKx.jwk,
					nx: base64UrlEncode(randomBytes(32)),
					capabilities: [],
					notAfter: null,
					via: "pairing",
					hostId,
				},
			}),
			adminSig.privateKey,
		);
		const hubObj = defaultHubs.get(accountId);
		if (!hubObj?.hub) throw new Error("Expected AccountHubObject");
		await runEffect(
			hubObj.hub.account.membership.appendEntries({
				accountId,
				entries: [addHost],
			}),
		);

		const issueTok = async (sig: ReturnType<typeof p256Keygen>, principal: string) => {
			const tokUrl = "https://api.hudson.example/v1/token";
			const tokRes = await runFetch(
				new Request(tokUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						dpop: await dpopFor(sig, "POST", tokUrl),
					},
					body: JSON.stringify({ account: accountId, principal }),
				}),
			);
			expect(tokRes.status).toBe(200);
			return ((await tokRes.json()) as { readonly access_token: string }).access_token;
		};
		const adminToken = await issueTok(adminSig, adminId);
		const hostToken = await issueTok(hostSig, hostPrinId);

		const bindingId = "bnd_plan029_alarm";
		const chUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings`;
		const bindRes = await runFetch(
			new Request(chUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `DPoP ${adminToken}`,
					dpop: await dpopFor(adminSig, "POST", chUrl, adminToken),
				},
				body: JSON.stringify({
					bindingId,
					platform: "telegram",
					hostId,
					credentials: { botToken: "bot-029", webhookSecret: "sec-029" },
				}),
			}),
		);
		expect(bindRes.status).toBe(201);

		const linkIdUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/identities`;
		for (const uid of ["616161", "626262"]) {
			expect(
				(
					await runFetch(
						new Request(linkIdUrl, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `DPoP ${adminToken}`,
								dpop: await dpopFor(adminSig, "POST", linkIdUrl, adminToken),
							},
							body: JSON.stringify({
								platformUserId: uid,
								principalKind: "owner",
								display: `Owner ${uid}`,
							}),
						}),
					)
				).status,
			).toBe(201);
		}

		const gwDb = defaultGwDbs.get(bindingId);
		const gw = defaultGateways.get(bindingId);
		if (!gwDb || !gw) throw new Error("Expected ChannelGatewayObject");

		const wallSec = Math.floor(Date.now() / 1000);
		const hookA = await runFetch(
			new Request(`https://api.hudson.example/ch/${bindingId}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "sec-029",
				},
				body: JSON.stringify({
					update_id: 201,
					message: {
						message_id: 1,
						date: wallSec,
						chat: { id: 616161, type: "private" },
						from: { id: 616161, is_bot: false, first_name: "Owner A" },
						text: "Burst A",
					},
				}),
			}),
		);
		expect(hookA.status).toBe(200);
		const alarmA = await gwDb.cfState.storage.getAlarm();
		expect(alarmA).not.toBeNull();
		if (alarmA === null) throw new Error("Expected alarmA");

		await Bun.sleep(25);
		const hookB = await runFetch(
			new Request(`https://api.hudson.example/ch/${bindingId}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "sec-029",
				},
				body: JSON.stringify({
					update_id: 202,
					message: {
						message_id: 2,
						date: wallSec,
						chat: { id: 626262, type: "private" },
						from: { id: 626262, is_bot: false, first_name: "Owner B" },
						text: "Burst B",
					},
				}),
			}),
		);
		expect(hookB.status).toBe(200);
		const hookBJson = (await hookB.json()) as { readonly nextDueAt?: number };
		expect(typeof hookBJson.nextDueAt).toBe("number");
		expect(hookBJson.nextDueAt ?? 0).toBeGreaterThan(alarmA);
		expect(await gwDb.cfState.storage.getAlarm()).toBe(alarmA);

		const earlierAlarm = alarmA - 200;
		await gwDb.cfState.storage.setAlarm(earlierAlarm);
		const offersUrl = `https://api.hudson.example/v1/accounts/${accountId}/channels/bindings/${bindingId}/offers`;
		const pollBeforeDue = await runFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: {
					authorization: `DPoP ${hostToken}`,
					dpop: await dpopFor(hostSig, "GET", offersUrl, hostToken),
				},
			}),
		);
		expect(pollBeforeDue.status).toBe(200);
		expect(await gwDb.cfState.storage.getAlarm()).toBe(earlierAlarm);

		await Bun.sleep(650);
		await gwDb.cfState.storage.deleteAlarm();
		gatewayTxCalls = 0;
		failGatewayTxOnCall = 1;
		await expect(gw.alarm()).rejects.toThrow("transient sqlite alarm error");
		expect(gatewayTxCalls).toBe(1);

		gatewayTxCalls = 0;
		failGatewayTxOnCall = 3;
		await expect(gw.alarm()).rejects.toThrow("transient sqlite alarm error");
		expect(gatewayTxCalls).toBe(3);

		await gw.alarm();
		const reofferAlarm = await gwDb.cfState.storage.getAlarm();
		expect(reofferAlarm).not.toBeNull();
		expect(reofferAlarm ?? 0).toBeGreaterThan(alarmA);

		const pollAfterRetry = await runFetch(
			new Request(offersUrl, {
				method: "GET",
				headers: {
					authorization: `DPoP ${hostToken}`,
					dpop: await dpopFor(hostSig, "GET", offersUrl, hostToken),
				},
			}),
		);
		expect(pollAfterRetry.status).toBe(200);
		const offeredBody = (await pollAfterRetry.json()) as {
			readonly offers: readonly { readonly burstId: string }[];
		};
		expect(offeredBody.offers.length).toBe(2);
	});
});
