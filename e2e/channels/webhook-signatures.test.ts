import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CarrierFailure, type CarrierPacket, makeChannelAdapter } from "@hudson/channels";
import {
	AccountHub,
	createHookPublicToken,
	type DurableObjectPort,
	type DurableSqlBinding,
	type DurableStoragePort,
	handleChannelGatewayHttpRequest,
	makeHubChannelGateway,
	type WebSocketPort,
} from "@hudson/hub";
import {
	base32Encode,
	base64UrlEncode,
	hexEncode,
	hmacSha256,
	p256Keygen,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { generateHpkeKeyPair } from "@hudson/protocol/hpke";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	hostIdFromSigningKey,
	jwkThumbprint,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";

const utf8 = new TextEncoder();

function flipLastByteInJsonString(bytes: Uint8Array, needle: string): Uint8Array<ArrayBuffer> {
	const copy = toOwnedBytes(bytes);
	const text = new TextDecoder().decode(copy);
	const idx = text.indexOf(needle);
	if (idx < 0) {
		throw new Error(`Missing tamper target ${needle}`);
	}
	const targetIdx = idx + needle.length - 1;
	copy[targetIdx] = (copy[targetIdx] ?? 0) ^ 0x01;
	return copy;
}

function flipLastHexNibble(hex: string): string {
	const last = hex.slice(-1).toLowerCase();
	const next = last === "0" ? "1" : "0";
	return `${hex.slice(0, -1)}${next}`;
}

type HubGateway = Effect.Success<ReturnType<typeof makeHubChannelGateway>>;

async function withChannelGateway<A>(
	run: (ctx: {
		readonly gateway: HubGateway;
		readonly register: (params: {
			readonly bindingId: string;
			readonly platform: "discord" | "whatsapp" | "imessage" | "github" | "slack" | "telegram";
			readonly credentials: Record<string, string>;
			readonly ownerUserId?: string;
		}) => Effect.Effect<void, unknown>;
	}) => Effect.Effect<A, unknown>,
): Promise<A> {
	const accountId = "acct_webhooktest00000000000000";
	const adminActor = {
		account: accountId,
		principal: "p_aaaaaaaaaaaaaaaaaaaa",
		kind: "device" as const,
		role: "admin",
		thumbprint: "thumb_webhook_e2e",
		sigJwk: p256Keygen().jwk,
		kxJwk: p256Keygen().jwk,
		nxPub: "nx_webhook_e2e",
		epoch: 1,
		scope: "cp:channels",
		mseq: 0,
	};
	return await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const hpke = yield* generateHpkeKeyPair("p256");
				const gateway = yield* makeHubChannelGateway({
					accountId,
					ingressKey: randomBytes(32),
					mediaSigningSecret: `media-${hexEncode(randomBytes(24))}`,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_e2e_1"),
					managerNamed: () => Effect.succeed(null),
				});
				const register = (params: {
					readonly bindingId: string;
					readonly platform: "discord" | "whatsapp" | "imessage" | "github" | "slack" | "telegram";
					readonly credentials: Record<string, string>;
					readonly ownerUserId?: string;
				}) =>
					Effect.gen(function* () {
						yield* gateway.registerBindingAsOwner({
							actor: adminActor,
							input: {
								bindingId: params.bindingId,
								platform: params.platform,
								runtime: "gateway",
								generation: 1,
								credentials: params.credentials,
							},
							acquireAdapter: (b) => Effect.succeed(makeChannelAdapter(b)),
						});
						if (params.ownerUserId) {
							yield* gateway.linkIdentity({
								bindingId: params.bindingId,
								platformUserId: params.ownerUserId,
								principalKind: "owner",
								principalId: adminActor.principal,
							});
						}
					});
				return yield* run({ gateway, register });
			}),
		),
	);
}

function rejectCase(
	gateway: HubGateway,
	params: {
		readonly bindingId: string;
		readonly platform: "discord" | "whatsapp" | "imessage" | "github" | "slack" | "telegram";
		readonly url: string;
		readonly headers: Record<string, string>;
		readonly body: Uint8Array<ArrayBuffer>;
		readonly receivedAt: number;
	},
) {
	return Effect.gen(function* () {
		const packet: CarrierPacket = {
			bindingId: params.bindingId,
			generation: 1,
			method: "POST",
			url: params.url,
			headers: params.headers,
			body: params.body,
			receivedAt: params.receivedAt,
			transport: "webhook",
		};
		const direct = yield* Effect.result(gateway.inner.receivePacket(packet));
		expect(direct._tag).toBe("Failure");
		if (direct._tag === "Failure") {
			expect(direct.failure).toBeInstanceOf(CarrierFailure);
			if (direct.failure instanceof CarrierFailure) {
				expect(direct.failure.code).toBe("invalid_signature");
				expect(direct.failure.statusCode).toBe(401);
				expect(direct.failure.platform).toBe(params.platform);
			}
		}
		const httpRes = yield* handleChannelGatewayHttpRequest(
			gateway,
			new Request(params.url, {
				method: "POST",
				headers: params.headers,
				body: params.body,
			}),
			params.bindingId,
		);
		expect(httpRes.status).toBe(401);
		const json = yield* Effect.promise(() => httpRes.json() as Promise<{ error?: string }>);
		expect(json.error).toBe("unauthorized");
	});
}

describe("Channel webhook signature rejection across discord, whatsapp, imessage, and github", () => {
	test("discord rejects missing, tampered, malformed non-hex, tampered-body, and stale-timestamp Ed25519 signatures while accepting valid requests", async () => {
		const edKp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const pubHex = hexEncode(new Uint8Array(await crypto.subtle.exportKey("raw", edKp.publicKey)));
		const bindingId = "bnd_discord_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/discord";
		const bodyText = JSON.stringify({
			type: 2,
			id: "123456789012345678",
			channel_id: "987654321098765432",
			user: { id: "user_discord_owner", username: "owner" },
			data: { name: "status", options: [] },
		});
		const body = toOwnedBytes(utf8.encode(bodyText));

		const signDiscord = async (ts: string, payload: Uint8Array): Promise<string> => {
			const prefix = utf8.encode(ts);
			const msg = new Uint8Array(prefix.byteLength + payload.byteLength);
			msg.set(prefix, 0);
			msg.set(payload, prefix.byteLength);
			const sig = await crypto.subtle.sign("Ed25519", edKp.privateKey, msg);
			return hexEncode(new Uint8Array(sig));
		};

		const nowMs = Date.now();
		const nowSec = Math.floor(nowMs / 1_000);
		const validTs = String(nowSec);
		const validSig = await signDiscord(validTs, body);

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "discord",
					credentials: {
						botToken: `discord-bot-${hexEncode(randomBytes(8))}`,
						publicKey: pubHex,
					},
					ownerUserId: "user_discord_owner",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: {
						"x-signature-ed25519": validSig,
						"x-signature-timestamp": validTs,
					},
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: {
							"x-signature-ed25519": validSig,
							"x-signature-timestamp": validTs,
						},
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				yield* rejectCase(gateway, {
					bindingId,
					platform: "discord",
					url,
					headers: { "x-signature-timestamp": validTs },
					body,
					receivedAt: nowMs,
				});

				yield* rejectCase(gateway, {
					bindingId,
					platform: "discord",
					url,
					headers: {
						"x-signature-ed25519": flipLastHexNibble(validSig),
						"x-signature-timestamp": validTs,
					},
					body,
					receivedAt: nowMs,
				});

				for (const malformedSig of ["not-hex!", "deadbeef", "abc", `${"z".repeat(128)}`, ""]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "discord",
						url,
						headers: {
							"x-signature-ed25519": malformedSig,
							"x-signature-timestamp": validTs,
						},
						body,
						receivedAt: nowMs,
					});
				}

				const tamperedBody = flipLastByteInJsonString(body, "status");
				yield* rejectCase(gateway, {
					bindingId,
					platform: "discord",
					url,
					headers: {
						"x-signature-ed25519": validSig,
						"x-signature-timestamp": validTs,
					},
					body: tamperedBody,
					receivedAt: nowMs,
				});

				const pastTs = String(nowSec - 305);
				const futureTs = String(nowSec + 305);
				for (const badTs of [pastTs, futureTs, "not-a-ts", "1700.5", ""]) {
					const sigForBadTs = yield* Effect.promise(() => signDiscord(badTs, body));
					yield* rejectCase(gateway, {
						bindingId,
						platform: "discord",
						url,
						headers: {
							"x-signature-ed25519": sigForBadTs,
							"x-signature-timestamp": badTs,
						},
						body,
						receivedAt: nowMs,
					});
				}
			}),
		);
	});

	test("whatsapp rejects missing, tampered, malformed non-hex, and tampered-body HMAC-SHA256 signatures while accepting valid requests", async () => {
		const appSecret = `wa-secret-${hexEncode(randomBytes(16))}`;
		const bindingId = "bnd_whatsapp_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/whatsapp";
		const nowMs = Date.now();
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					entry: [
						{
							changes: [
								{
									value: {
										metadata: { phone_number_id: "100020003000" },
										contacts: [{ wa_id: "15550001234", profile: { name: "Owner" } }],
										messages: [
											{
												id: "wamid.e2e.1",
												from: "15550001234",
												type: "text",
												text: { body: "Check deployment status" },
											},
										],
									},
								},
							],
						},
					],
				}),
			),
		);
		const validHex = hexEncode(hmacSha256(utf8.encode(appSecret), body));
		const validSig = `sha256=${validHex}`;

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "whatsapp",
					credentials: {
						appSecret,
						phoneNumberId: "100020003000",
						accessToken: `wa-token-${hexEncode(randomBytes(8))}`,
					},
					ownerUserId: "15550001234",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: { "x-hub-signature-256": validSig },
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: { "x-hub-signature-256": validSig },
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				yield* rejectCase(gateway, {
					bindingId,
					platform: "whatsapp",
					url,
					headers: {},
					body,
					receivedAt: nowMs,
				});

				yield* rejectCase(gateway, {
					bindingId,
					platform: "whatsapp",
					url,
					headers: { "x-hub-signature-256": `sha256=${flipLastHexNibble(validHex)}` },
					body,
					receivedAt: nowMs,
				});

				for (const malformedSig of [
					"not-hex!",
					"sha256=zzzz",
					"sha256=deadbeef",
					"sha256=abc",
					validHex,
				]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "whatsapp",
						url,
						headers: { "x-hub-signature-256": malformedSig },
						body,
						receivedAt: nowMs,
					});
				}

				const tamperedBody = flipLastByteInJsonString(body, "Check deployment status");
				yield* rejectCase(gateway, {
					bindingId,
					platform: "whatsapp",
					url,
					headers: { "x-hub-signature-256": validSig },
					body: tamperedBody,
					receivedAt: nowMs,
				});
			}),
		);
	});

	test("imessage (Linq) rejects missing, tampered, malformed non-hex, and tampered-body HMAC-SHA256 signatures while accepting valid requests", async () => {
		const signingSecret = `linq-secret-${hexEncode(randomBytes(16))}`;
		const bindingId = "bnd_imessage_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/imessage";
		const nowMs = Date.now();
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					guid: "imsg-e2e-1",
					chatGuid: "iMessage;-;+15550009999",
					sender: "+15550009999",
					text: "Status report please",
				}),
			),
		);
		const validHex = hexEncode(hmacSha256(utf8.encode(signingSecret), body));
		const validSig = `sha256=${validHex}`;

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "imessage",
					credentials: {
						signingSecret,
						apiToken: `linq-token-${hexEncode(randomBytes(8))}`,
					},
					ownerUserId: "+15550009999",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: { "x-linq-signature": validSig },
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: { "x-linq-signature": validSig },
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				yield* rejectCase(gateway, {
					bindingId,
					platform: "imessage",
					url,
					headers: {},
					body,
					receivedAt: nowMs,
				});

				yield* rejectCase(gateway, {
					bindingId,
					platform: "imessage",
					url,
					headers: { "x-linq-signature": `sha256=${flipLastHexNibble(validHex)}` },
					body,
					receivedAt: nowMs,
				});

				for (const malformedSig of ["not-hex!", "sha256=zzzz", "sha256=deadbeef", "abc", ""]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "imessage",
						url,
						headers: { "x-linq-signature": malformedSig },
						body,
						receivedAt: nowMs,
					});
				}

				const tamperedBody = flipLastByteInJsonString(body, "Status report please");
				yield* rejectCase(gateway, {
					bindingId,
					platform: "imessage",
					url,
					headers: { "x-linq-signature": validSig },
					body: tamperedBody,
					receivedAt: nowMs,
				});
			}),
		);
	});

	test("github rejects missing, tampered, malformed non-hex, and tampered-body HMAC-SHA256 signatures while accepting valid requests", async () => {
		const webhookSecret = `gh-secret-${hexEncode(randomBytes(16))}`;
		const bindingId = "bnd_github_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/github";
		const nowMs = Date.now();
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					installation: { id: 4242 },
					repository: { full_name: "hudson/core" },
					issue: { number: 77 },
					comment: { id: 901, body: "@hudson-bot summarize PR checks" },
					sender: { login: "chris", type: "User" },
				}),
			),
		);
		const validHex = hexEncode(hmacSha256(utf8.encode(webhookSecret), body));
		const validSig = `sha256=${validHex}`;
		const baseHeaders = {
			"x-github-event": "issue_comment",
			"x-github-delivery": "deliv-gh-e2e-1",
		};

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "github",
					credentials: {
						webhookSecret,
						installationId: "4242",
					},
					ownerUserId: "chris",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: { ...baseHeaders, "x-hub-signature-256": validSig },
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: { ...baseHeaders, "x-hub-signature-256": validSig },
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				yield* rejectCase(gateway, {
					bindingId,
					platform: "github",
					url,
					headers: baseHeaders,
					body,
					receivedAt: nowMs,
				});

				yield* rejectCase(gateway, {
					bindingId,
					platform: "github",
					url,
					headers: {
						...baseHeaders,
						"x-hub-signature-256": `sha256=${flipLastHexNibble(validHex)}`,
					},
					body,
					receivedAt: nowMs,
				});

				for (const malformedSig of [
					"not-hex!",
					"sha256=zzzz",
					"sha256=deadbeef",
					"sha256=abc",
					validHex,
				]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "github",
						url,
						headers: { ...baseHeaders, "x-hub-signature-256": malformedSig },
						body,
						receivedAt: nowMs,
					});
				}

				const tamperedBody = flipLastByteInJsonString(body, "@hudson-bot summarize PR checks");
				yield* rejectCase(gateway, {
					bindingId,
					platform: "github",
					url,
					headers: { ...baseHeaders, "x-hub-signature-256": validSig },
					body: tamperedBody,
					receivedAt: nowMs,
				});
			}),
		);
	});

	test("slack rejects missing, tampered, malformed, tampered-body, stale-timestamp, and socket-token-header signatures while accepting valid requests", async () => {
		const signingSecret = `slack-secret-${hexEncode(randomBytes(16))}`;
		const bindingId = "bnd_slack_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/slack";
		const nowMs = Date.now();
		const nowSec = Math.floor(nowMs / 1_000);
		const validTs = String(nowSec);
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					type: "event_callback",
					event: {
						type: "message",
						channel: "D1001",
						channel_type: "im",
						user: "U_SLACK_OWNER",
						text: "Ship the release",
						ts: "1700000000.000100",
					},
				}),
			),
		);
		const signSlack = (ts: string, payload: Uint8Array) => {
			const prefix = utf8.encode(`v0:${ts}:`);
			const base = new Uint8Array(prefix.byteLength + payload.byteLength);
			base.set(prefix, 0);
			base.set(payload, prefix.byteLength);
			const hex = hexEncode(hmacSha256(utf8.encode(signingSecret), base));
			return { hex, header: `v0=${hex}` };
		};
		const valid = signSlack(validTs, body);

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "slack",
					credentials: {
						signingSecret,
						botToken: `xoxb-${hexEncode(randomBytes(8))}`,
					},
					ownerUserId: "U_SLACK_OWNER",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: {
						"x-slack-signature": valid.header,
						"x-slack-request-timestamp": validTs,
					},
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: {
							"x-slack-signature": valid.header,
							"x-slack-request-timestamp": validTs,
						},
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				yield* rejectCase(gateway, {
					bindingId,
					platform: "slack",
					url,
					headers: { "x-slack-request-timestamp": validTs },
					body,
					receivedAt: nowMs,
				});

				yield* rejectCase(gateway, {
					bindingId,
					platform: "slack",
					url,
					headers: {
						"x-slack-signature": `v0=${flipLastHexNibble(valid.hex)}`,
						"x-slack-request-timestamp": validTs,
					},
					body,
					receivedAt: nowMs,
				});

				for (const malformedSig of ["not-hex!", "v0=zzzz", "v0=deadbeef", valid.hex, ""]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "slack",
						url,
						headers: {
							"x-slack-signature": malformedSig,
							"x-slack-request-timestamp": validTs,
						},
						body,
						receivedAt: nowMs,
					});
				}

				const tamperedBody = flipLastByteInJsonString(body, "Ship the release");
				yield* rejectCase(gateway, {
					bindingId,
					platform: "slack",
					url,
					headers: {
						"x-slack-signature": valid.header,
						"x-slack-request-timestamp": validTs,
					},
					body: tamperedBody,
					receivedAt: nowMs,
				});

				for (const badTs of [String(nowSec - 305), String(nowSec + 305), "not-a-ts", ""]) {
					const sig = signSlack(badTs, body).header;
					yield* rejectCase(gateway, {
						bindingId,
						platform: "slack",
						url,
						headers: {
							"x-slack-signature": sig,
							"x-slack-request-timestamp": badTs,
						},
						body,
						receivedAt: nowMs,
					});
				}

				const socketTokenRes = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: {
							"x-slack-signature": valid.header,
							"x-slack-request-timestamp": validTs,
							"x-slack-socket-token": "spoofed-socket-token",
						},
						body,
					}),
					bindingId,
				);
				expect(socketTokenRes.status).toBe(401);
			}),
		);
	});

	test("telegram rejects missing, wrong, and empty x-telegram-bot-api-secret-token headers while accepting valid requests", async () => {
		const webhookSecret = `tg-secret-${hexEncode(randomBytes(16))}`;
		const bindingId = "bnd_telegram_webhook_e2e";
		const url = "https://hub.hudson.test/webhooks/telegram";
		const nowMs = Date.now();
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					update_id: 77,
					message: {
						message_id: 101,
						date: Math.floor(nowMs / 1_000),
						chat: { id: 4242, type: "private" },
						from: { id: 4242, is_bot: false, first_name: "Owner" },
						text: "Check status",
					},
				}),
			),
		);

		await withChannelGateway(({ gateway, register }) =>
			Effect.gen(function* () {
				yield* register({
					bindingId,
					platform: "telegram",
					credentials: {
						webhookSecret,
						botToken: `12345:${hexEncode(randomBytes(8))}`,
					},
					ownerUserId: "4242",
				});

				const directOk = yield* gateway.inner.receivePacket({
					bindingId,
					generation: 1,
					method: "POST",
					url,
					headers: { "x-telegram-bot-api-secret-token": webhookSecret },
					body,
					receivedAt: nowMs,
					transport: "webhook",
				});
				expect(directOk.acceptance.kind).toBe("messages");

				const httpOk = yield* handleChannelGatewayHttpRequest(
					gateway,
					new Request(url, {
						method: "POST",
						headers: { "x-telegram-bot-api-secret-token": webhookSecret },
						body,
					}),
					bindingId,
				);
				expect(httpOk.status).toBe(200);

				for (const badHeaders of [
					{},
					{ "x-telegram-bot-api-secret-token": "" },
					{ "x-telegram-bot-api-secret-token": `${webhookSecret}x` },
					{ "x-telegram-bot-api-secret-token": "wrong-secret" },
				]) {
					yield* rejectCase(gateway, {
						bindingId,
						platform: "telegram",
						url,
						headers: badHeaders,
						body,
						receivedAt: nowMs,
					});
				}
			}),
		);
	});

	test("AccountHub HTTP /h/:token rejects SNS http:// SigningCertURL, http:// SubscribeURL, and non-AWS cert URLs with 401", async () => {
		const db = new Database(":memory:");
		const kv = new Map<string, unknown>();
		const sockets = new Set<WebSocketPort>();
		let alarmTime: number | null = null;
		const storage: DurableStoragePort = {
			sql: {
				exec<Row extends Record<string, unknown>>(
					sql: string,
					...bindings: readonly DurableSqlBinding[]
				) {
					const q = db.query(sql);
					const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
					const rows = q.all(...args) as Row[];
					const changes = db.query<{ n: number }, []>("SELECT changes() AS n").get();
					return {
						rowsWritten: changes?.n ?? 0,
						toArray: () => rows,
						one: () => {
							const [first] = rows;
							if (rows.length !== 1 || first === undefined) {
								throw new Error("Expected one row");
							}
							return first;
						},
						[Symbol.iterator]: () => rows[Symbol.iterator](),
					};
				},
			},
			transactionSync: (fn) => db.transaction(fn)(),
			get: async <T>(k: string) => kv.get(k) as T | undefined,
			put: async (k, v) => {
				kv.set(k, v);
			},
			delete: async (k) => kv.delete(k),
			list: async <T>(opts?: { readonly prefix?: string; readonly limit?: number }) => {
				const out = new Map<string, T>();
				for (const [k, v] of kv) {
					if (opts?.prefix && !k.startsWith(opts.prefix)) continue;
					out.set(k, v as T);
					if (opts?.limit !== undefined && out.size >= opts.limit) break;
				}
				return out;
			},
			getAlarm: async () => alarmTime,
			setAlarm: async (n) => {
				alarmTime = n;
			},
			deleteAlarm: async () => {
				alarmTime = null;
			},
		};
		const port: DurableObjectPort = {
			storage,
			acceptWebSocket: (ws) => sockets.add(ws),
			getWebSockets: () => [...sockets].filter((s) => s.readyState === 1),
			setWebSocketAutoResponse: () => {},
			getWebSocketAutoResponseTimestamp: () => null,
			blockConcurrencyWhile: (fn) => fn(),
		};

		const adminSig = p256Keygen();
		const adminKx = p256Keygen();
		const nowSec = Math.floor(Date.now() / 1_000);
		const adminId = `p_${base32Encode(sha256(utf8.encode(jwkThumbprint(adminSig.jwk)))).slice(0, 20)}`;
		const adminKid = jwkThumbprint(adminSig.jwk);
		const genesis = createGenesisEntry(
			{
				origin: "https://hub.hudson.test",
				rpId: "hub.hudson.test",
				device: {
					principalId: adminId,
					kind: "device",
					role: "admin",
					name: "SNS Admin Mac",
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
		const hostSig = p256Keygen();
		const hostKx = p256Keygen();
		const hostId = hostIdFromSigningKey(hostSig.jwk);
		const hostPrincipalId = `p_${base32Encode(sha256(utf8.encode(jwkThumbprint(hostSig.jwk)))).slice(0, 20)}`;
		const addHost = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				ts: nowSec + 1,
				op: "add_principal",
				signer: { type: "device", kid: adminKid },
				body: {
					principalId: hostPrincipalId,
					kind: "host",
					role: "host",
					name: "SNS Test Host",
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

		const masterSecret = randomBytes(32);
		const hub = new AccountHub(port, { accountId, masterSecret });
		await Effect.runPromise(
			hub.account.membership.registerGenesis({ entries: [genesis], expectedAccountId: accountId }),
		);
		await Effect.runPromise(
			hub.account.membership.appendEntries({ accountId, entries: [addHost] }),
		);

		const hookId = "hk_01J9SNS0000000000000000001";
		const sourceId = "src_01J9SNS0000000000000000001";
		const targetId = "proj_01J9SNS0000000000000000001";
		const topicArn = "arn:aws:sns:us-east-1:123456789012:hudson-alerts";
		const token = createHookPublicToken(masterSecret, accountId, hookId);
		await Effect.runPromise(
			hub.account.eventIntake.registerHook({
				hookId,
				sourceId,
				targetId,
				hostId,
				provider: "sns",
				token,
				config: { topicArn },
			}),
		);

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req) => hub.fetch(req),
		});
		try {
			const hookUrl = `${server.url.origin}/h/${token}`;
			const validHex = hexEncode(randomBytes(16));
			const dummySig = Buffer.from(randomBytes(64)).toString("base64");
			const badPayloads = [
				{
					Type: "Notification",
					MessageId: "sns-e2e-http-cert",
					TopicArn: topicArn,
					Message: '{"AlarmName":"Test","NewStateValue":"ALARM"}',
					Timestamp: new Date().toISOString(),
					SignatureVersion: "2",
					SigningCertURL: `http://sns.us-east-1.amazonaws.com/SimpleNotificationService-${validHex}.pem`,
					Signature: dummySig,
				},
				{
					Type: "Notification",
					MessageId: "sns-e2e-spoofed-host",
					TopicArn: topicArn,
					Message: '{"AlarmName":"Test","NewStateValue":"ALARM"}',
					Timestamp: new Date().toISOString(),
					SignatureVersion: "2",
					SigningCertURL: `https://evil.example/SimpleNotificationService-${validHex}.pem`,
					Signature: dummySig,
				},
				{
					Type: "Notification",
					MessageId: "sns-e2e-wrong-region",
					TopicArn: topicArn,
					Message: '{"AlarmName":"Test","NewStateValue":"ALARM"}',
					Timestamp: new Date().toISOString(),
					SignatureVersion: "2",
					SigningCertURL: `https://sns.us-west-2.amazonaws.com/SimpleNotificationService-${validHex}.pem`,
					Signature: dummySig,
				},
				{
					Type: "SubscriptionConfirmation",
					MessageId: "sns-e2e-http-subscribe",
					TopicArn: topicArn,
					Token: "tok-1",
					SubscribeURL: `http://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(topicArn)}&Token=tok-1`,
					Message: "Confirm",
					Timestamp: new Date().toISOString(),
					SignatureVersion: "2",
					SigningCertURL: `https://sns.us-east-1.amazonaws.com/SimpleNotificationService-${validHex}.pem`,
					Signature: dummySig,
				},
			];
			for (const payload of badPayloads) {
				const res = await fetch(hookUrl, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
				});
				expect(res.status).toBe(401);
			}
		} finally {
			server.stop(true);
			db.close();
		}
	});
});
