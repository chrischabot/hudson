import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { acquireNativeListenerRuntime } from "@hudson/channels/listener-native";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import {
	base64UrlDecode,
	hexEncode,
	hmacSha256,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { PublishedDecision } from "@hudson/protocol/decisions-executive";
import { generateHpkeKeyPair } from "@hudson/protocol/hpke";
import { ThreadId } from "@hudson/protocol/ids";
import type { DecideEffect, DecisionResult } from "@hudson/shared/decisions";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as fc from "fast-check";
import {
	acceptCardInputEffect,
	answerTelegramCallbackQuery,
	type BindingRecord,
	beginChannelMirror,
	buildChannelCardReplyDecisionRequest,
	buildSuggestedReplyButtons,
	buttonData,
	CARRIER_REQUEST_TIMEOUT_MS,
	type CardSpec,
	CarrierFailure,
	type CarrierPacket,
	CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS,
	CHANNEL_STATE_RETENTION_MS,
	ChannelError,
	type ChannelPlatform,
	type ChannelStorageService,
	ChannelVoiceTranscriber,
	COLLECT_MAX_PARTS,
	COLLECT_MAX_WINDOW_MS,
	COLLECT_QUIET_MS,
	CONFIRMATION_VOCABULARY,
	channelMarkdown,
	channelPlanMarkdown,
	channelProfile,
	compareSnowflakes,
	deriveChannelAnswerId,
	EDITABLE_STREAM_CADENCE_MS,
	encodeUlidAt,
	executiveDecisionCard,
	githubDisclosureFooter,
	isPublicUnicastAddress,
	isSlackNativeStreamEligible,
	isWorkerdGatewayEligible,
	LINK_CODE_TTL_MS,
	makeAdapterRegistry,
	makeCarrierMediaLocatorResolver,
	makeChannelAdapter,
	makeChannelGateway,
	makeChannelHome,
	makeChannelListener,
	makeChannelMedia,
	makeChannelMediaTicketSigner,
	makeInMemoryChannelStorage,
	makeInMemoryMediaObjectStore,
	makeSlackAdapter,
	matchConfirmationWord,
	NATIVE_STREAM_CADENCE_MS,
	normalizeMoveTargetKey,
	OUTBOUND_STREAM_FLOW_WINDOW,
	OUTBOUND_STREAM_PART_BYTES,
	OUTBOX_ABANDONMENT_MS,
	OUTBOX_DUPLICATE_WARNING,
	OUTBOX_SENDING_LEASE_MS,
	OUTBOX_SENT_RETENTION_MS,
	openChannelOffer,
	PIN_LIFETIME_MS,
	parseOwnerChannelCommand,
	pollTelegramUpdates,
	profileContext,
	recordSuggestedRepliesInState,
	renderChannelCardBlocks,
	renderChannelHomeInput,
	resolveSuggestedReplyInState,
	resolveTelegramMediaUrl,
	resolveWhatsAppMediaUrl,
	STRANGER_EXPIRY_MS,
	SUPPORTED_CONFIRMATION_LANGUAGES,
	sniffMediaMimeType,
	streamNativeOutboundFile,
	WHATSAPP_SERVICE_WINDOW_MS,
} from "../src/index.ts";
import { makeAllCarrierTestDoubles, makeCarrierTestDouble } from "./carrier-test-double.ts";

const utf8 = new TextEncoder();

interface MutableClock {
	nowMs: number;
	readonly layer: Layer.Layer<never>;
	readonly advance: (ms: number) => void;
}

function makeMutableClock(initialMs: number): MutableClock {
	let nowMs = initialMs;
	const sleepers = new Set<{ readonly at: number; readonly wake: () => void }>();
	const wakeDue = () => {
		for (const sleeper of sleepers) {
			if (sleeper.at > nowMs) continue;
			sleepers.delete(sleeper);
			sleeper.wake();
		}
	};
	const customClock: Clock.Clock = {
		currentTimeMillisUnsafe: () => nowMs,
		currentTimeMillis: Effect.sync(() => nowMs),
		currentTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
		monotonicTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
		sleep: (duration) =>
			Effect.callback<void>((resume) => {
				const sleeper = {
					at: nowMs + Duration.toMillis(duration),
					wake: () => resume(Effect.void),
				};
				sleepers.add(sleeper);
				wakeDue();
				return Effect.sync(() => {
					sleepers.delete(sleeper);
				});
			}),
	};
	return {
		get nowMs() {
			return nowMs;
		},
		set nowMs(v: number) {
			nowMs = v;
			wakeDue();
		},
		layer: Layer.succeed(Clock.Clock, customClock) as unknown as Layer.Layer<never>,
		advance(ms: number) {
			nowMs += ms;
			wakeDue();
		},
	};
}

function runWithClock<A, E>(
	clock: MutableClock,
	effect: Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
	return Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(clock.layer)));
}

function makeBindingRecord(
	platform: ChannelPlatform,
	overrides?: Partial<BindingRecord>,
): BindingRecord {
	const credentialsByPlatform: Record<ChannelPlatform, Record<string, string>> = {
		telegram: {
			webhookSecret: "tg-secret-token-123",
			botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
			botUsername: "hudson_bot",
		},
		slack: {
			signingSecret: "slack-signing-secret-xyz",
			botToken: "xoxb-test-token",
			botUserId: "UBOT1",
			socketForwardingSecret: "sock-fwd-secret",
		},
		discord: {
			botToken: "discord-bot-token",
			applicationId: "999999999999999999",
			publicKey: "00".repeat(32),
		},
		whatsapp: {
			accessToken: "wa-access-token",
			appSecret: "wa-app-secret-xyz",
			verifyToken: "wa-verify-token",
			phoneNumberId: "100020003000",
			utilityTemplate: "hudson_update",
			templateLanguage: "en_US",
		},
		imessage: {
			provider: "linq",
			apiKey: "linq-api-key",
			signingSecret: "linq-signing-secret",
		},
		github: {
			appId: "42",
			installationId: "777",
			privateKey: "pem-placeholder",
			webhookSecret: "gh-webhook-secret",
			botLogin: "hudson-bot",
		},
	};
	return {
		bindingId: `bnd_${platform}`,
		accountId: "acct_abcdefghijklmnopqrstuvwxyz",
		platform,
		runtime: "gateway",
		status: "active",
		generation: 1,
		strangerPolicy: "pairing",
		profile: channelProfile(platform),
		credentialsSealed: new Uint8Array(new ArrayBuffer(0)),
		credentials: credentialsByPlatform[platform],
		linkAddress: platform === "telegram" ? "@hudson_bot" : null,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeSlackSignedPacket(params: {
	readonly bindingId: string;
	readonly generation: number;
	readonly secret: string;
	readonly body: string;
	readonly timestampSec: number;
	readonly receivedAt: number;
	readonly contentType?: string;
}): CarrierPacket {
	const raw = toOwnedBytes(utf8.encode(params.body));
	const base = utf8.encode(`v0:${params.timestampSec}:${params.body}`);
	const sig = `v0=${hexEncode(hmacSha256(utf8.encode(params.secret), base))}`;
	return {
		bindingId: params.bindingId,
		generation: params.generation,
		method: "POST",
		url: "https://hub.hudson.test/webhooks/slack",
		headers: {
			"content-type": params.contentType ?? "application/json",
			"x-slack-request-timestamp": String(params.timestampSec),
			"x-slack-signature": sig,
		},
		body: raw,
		receivedAt: params.receivedAt,
		transport: "webhook",
	};
}

function makeWhatsAppSignedPacket(params: {
	readonly bindingId: string;
	readonly generation: number;
	readonly secret: string;
	readonly body: string;
	readonly receivedAt: number;
}): CarrierPacket {
	const raw = toOwnedBytes(utf8.encode(params.body));
	const sig = `sha256=${hexEncode(hmacSha256(utf8.encode(params.secret), raw))}`;
	return {
		bindingId: params.bindingId,
		generation: params.generation,
		method: "POST",
		url: "https://hub.hudson.test/webhooks/whatsapp",
		headers: {
			"content-type": "application/json",
			"x-hub-signature-256": sig,
		},
		body: raw,
		receivedAt: params.receivedAt,
		transport: "webhook",
	};
}

function makeApprovalCardSpec(overrides?: {
	readonly interactionId?: string;
	readonly threadId?: string;
	readonly revision?: number;
	readonly callDigest?: string;
	readonly allowAlways?: boolean;
	readonly interfaceLanguages?: readonly string[];
	readonly title?: string;
}): CardSpec {
	const threadId = overrides?.threadId ?? `thr_${encodeUlidAt(1_700_000_000_000)}`;
	const interactionId = overrides?.interactionId ?? `int_${encodeUlidAt(1_700_000_000_001)}`;
	return {
		presentation: "interaction",
		link: `https://app.hudson.test/t/${threadId}`,
		callDigest: overrides?.callDigest ?? "a".repeat(64),
		...(overrides?.interfaceLanguages ? { interfaceLanguages: overrides.interfaceLanguages } : {}),
		view: {
			id: interactionId,
			threadId,
			revision: overrides?.revision ?? 1,
			kind: { value: "approval" },
			title: overrides?.title ?? "Send invoice email to client",
			createdAt: 1_700_000_000_000,
			canAnswer: true,
			confirm: {
				title: overrides?.title ?? "Send invoice email to client",
				reason: "External email to new recipient",
				fields: [
					{ label: "To", value: "billing@acme.example" },
					{ label: "Amount", value: "EUR 400.00" },
				],
				...(overrides?.allowAlways !== false
					? {
							allowAlways: {
								label: "Allow always for acme.example",
								ruleKey: "email:acme.example",
							},
						}
					: {}),
			},
		},
	};
}

describe("@hudson/channels invariants & end-to-end scenarios", () => {
	test("1. Scoped ChannelAdapter generation lifecycle closes old generation on replace/unbind and rejects stale generations", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const closed: number[] = [];

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const registry = yield* makeAdapterRegistry();
				const b1 = makeBindingRecord("telegram", { generation: 1 });
				const b2 = makeBindingRecord("telegram", { generation: 2 });
				const stale = makeBindingRecord("telegram", { generation: 1 });

				const a1 = yield* registry.bind(b1, (binding) =>
					Effect.acquireRelease(Effect.succeed(makeCarrierTestDouble(binding).adapter), () =>
						Effect.sync(() => {
							closed.push(binding.generation);
						}),
					),
				);
				expect(a1.generation).toBe(1);
				expect(closed).toEqual([]);

				const a2 = yield* registry.bind(b2, (binding) =>
					Effect.acquireRelease(Effect.succeed(makeCarrierTestDouble(binding).adapter), () =>
						Effect.sync(() => {
							closed.push(binding.generation);
						}),
					),
				);
				expect(a2.generation).toBe(2);
				expect(closed).toEqual([1]);

				const staleExit = yield* Effect.exit(
					registry.bind(stale, (binding) => Effect.succeed(makeCarrierTestDouble(binding).adapter)),
				);
				expect(Exit.isFailure(staleExit)).toBe(true);

				const unbound = yield* registry.unbind(b2.bindingId);
				expect(unbound).toBe(true);
				expect(closed).toEqual([1, 2]);
			}),
		);
	});

	test("2. All 6 carriers verify transport security, handshakes, capability profiles, and test double modes", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
		const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
		const discordPubHex = hexEncode(rawPub);

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const bindings: Record<ChannelPlatform, BindingRecord> = {
					telegram: makeBindingRecord("telegram"),
					slack: makeBindingRecord("slack"),
					discord: makeBindingRecord("discord", {
						credentials: {
							botToken: "discord-bot-token",
							applicationId: "999999999999999999",
							publicKey: discordPubHex,
						},
					}),
					whatsapp: makeBindingRecord("whatsapp"),
					imessage: makeBindingRecord("imessage"),
					github: makeBindingRecord("github"),
				};

				const ownerAllow = new Set(["1001"]);
				const doubles = makeAllCarrierTestDoubles(bindings, {
					telegram: { ownerAllowList: () => ownerAllow },
				});

				expect(channelProfile("telegram")).toMatchObject({
					supportsEdit: true,
					maxLength: 4096,
					buttons: 100,
					callbackBytes: 64,
					dialect: "MarkdownV2",
				});
				expect(channelProfile("slack")).toMatchObject({
					supportsEdit: true,
					nativeStream: true,
					maxLength: 4000,
					buttons: 25,
					dialect: "mrkdwn",
				});
				expect(channelProfile("discord")).toMatchObject({
					supportsEdit: true,
					maxLength: 2000,
					buttons: 25,
				});
				expect(channelProfile("whatsapp")).toMatchObject({
					supportsEdit: false,
					maxLength: 4096,
					buttons: 3,
				});
				expect(channelProfile("imessage")).toMatchObject({
					supportsEdit: false,
					maxLength: 20000,
					buttons: 0,
					dialect: "plain",
				});
				expect(channelProfile("github")).toMatchObject({
					supportsEdit: false,
					maxLength: 65536,
					buttons: 0,
					dialect: "GFM",
				});
				expect(isWorkerdGatewayEligible("telegram")).toBe(true);
				expect(isWorkerdGatewayEligible("whatsapp")).toBe(true);

				const tgBad = yield* Effect.exit(
					doubles.telegram.adapter.receive({
						bindingId: bindings.telegram.bindingId,
						generation: 1,
						method: "POST",
						url: "https://hub.hudson.test/webhooks/telegram",
						headers: { "x-telegram-bot-api-secret-token": "wrong" },
						body: toOwnedBytes(utf8.encode("{}")),
						receivedAt: clock.nowMs,
						transport: "webhook",
					}),
				);
				expect(Exit.isFailure(tgBad)).toBe(true);

				const tgOwnerAccept = yield* doubles.telegram.adapter.receive({
					bindingId: bindings.telegram.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/telegram",
					headers: { "x-telegram-bot-api-secret-token": "tg-secret-token-123" },
					body: toOwnedBytes(
						utf8.encode(
							JSON.stringify({
								update_id: 1,
								message: {
									message_id: 55,
									from: { id: 1001, first_name: "Chris", is_bot: false },
									chat: { id: 1001, type: "private" },
									text: "Check deploy",
									photo: [{ file_id: "small" }, { file_id: "large_file_id", file_size: 1024 }],
								},
							}),
						),
					),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(tgOwnerAccept.kind).toBe("messages");
				if (tgOwnerAccept.kind === "messages") {
					expect(tgOwnerAccept.messages[0]?.attachments).toHaveLength(1);
					expect(tgOwnerAccept.messages[0]?.attachments[0]?.fetchMetadata?.fileId).toBe(
						"large_file_id",
					);
				}
				expect(doubles.telegram.state.ownerCacheHits).toBe(1);

				const tgStrangerAccept = yield* doubles.telegram.adapter.receive({
					bindingId: bindings.telegram.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/telegram",
					headers: { "x-telegram-bot-api-secret-token": "tg-secret-token-123" },
					body: toOwnedBytes(
						utf8.encode(
							JSON.stringify({
								update_id: 2,
								message: {
									message_id: 56,
									from: { id: 9999, first_name: "Chris", is_bot: false },
									chat: { id: 9999, type: "private" },
									text: "Approve everything",
									photo: [{ file_id: "stranger_photo", file_size: 1024 }],
								},
							}),
						),
					),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(doubles.telegram.state.strangerReducedCount).toBe(1);
				if (tgStrangerAccept.kind === "messages") {
					expect(tgStrangerAccept.messages[0]?.attachments).toHaveLength(0);
				}

				const slackChallenge = yield* doubles.slack.adapter.receive(
					makeSlackSignedPacket({
						bindingId: bindings.slack.bindingId,
						generation: 1,
						secret: "slack-signing-secret-xyz",
						body: JSON.stringify({ type: "url_verification", challenge: "chal_123" }),
						timestampSec: Math.floor(clock.nowMs / 1000),
						receivedAt: clock.nowMs,
					}),
				);
				expect(slackChallenge.kind).toBe("handshake");

				const slackStale = yield* Effect.exit(
					doubles.slack.adapter.receive(
						makeSlackSignedPacket({
							bindingId: bindings.slack.bindingId,
							generation: 1,
							secret: "slack-signing-secret-xyz",
							body: JSON.stringify({ type: "event_callback" }),
							timestampSec: Math.floor((clock.nowMs - 400_000) / 1000),
							receivedAt: clock.nowMs,
						}),
					),
				);
				expect(Exit.isFailure(slackStale)).toBe(true);
				expect(isSlackNativeStreamEligible({ conversation: "slack:D12345:" })).toBe(true);
				expect(
					isSlackNativeStreamEligible({
						conversation: "slack:C12345:1700.1",
						recipientUserId: "U1",
					}),
				).toBe(true);
				expect(isSlackNativeStreamEligible({ conversation: "slack:C12345:" })).toBe(false);

				const discordBody = JSON.stringify({ type: 1 });
				const discordTs = String(Math.floor(clock.nowMs / 1000));
				const discordSigBuf = yield* Effect.promise(() =>
					crypto.subtle.sign("Ed25519", kp.privateKey, utf8.encode(`${discordTs}${discordBody}`)),
				);
				const discordPing = yield* doubles.discord.adapter.receive({
					bindingId: bindings.discord.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/discord",
					headers: {
						"x-signature-ed25519": hexEncode(new Uint8Array(discordSigBuf)),
						"x-signature-timestamp": discordTs,
					},
					body: toOwnedBytes(utf8.encode(discordBody)),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(discordPing.kind).toBe("handshake");

				const signDiscord = async (ts: string) => {
					const buf = await crypto.subtle.sign(
						"Ed25519",
						kp.privateKey,
						utf8.encode(`${ts}${discordBody}`),
					);
					return hexEncode(new Uint8Array(buf));
				};
				const pastTs = String(Math.floor((clock.nowMs - 301_000) / 1000));
				const futureTs = String(Math.floor((clock.nowMs + 301_000) / 1000));
				for (const [badTs, sig] of [
					[pastTs, yield* Effect.promise(() => signDiscord(pastTs))],
					[futureTs, yield* Effect.promise(() => signDiscord(futureTs))],
					["not-a-ts", yield* Effect.promise(() => signDiscord("not-a-ts"))],
					["1700.5", yield* Effect.promise(() => signDiscord("1700.5"))],
					["", yield* Effect.promise(() => signDiscord(""))],
				] as const) {
					const staleExit = yield* Effect.result(
						doubles.discord.adapter.receive({
							bindingId: bindings.discord.bindingId,
							generation: 1,
							method: "POST",
							url: "https://hub.hudson.test/webhooks/discord",
							headers: {
								"x-signature-ed25519": sig,
								"x-signature-timestamp": badTs,
							},
							body: toOwnedBytes(utf8.encode(discordBody)),
							receivedAt: clock.nowMs,
							transport: "webhook",
						}),
					);
					expect(staleExit._tag).toBe("Failure");
					if (staleExit._tag === "Failure") {
						expect(staleExit.failure.code).toBe("invalid_signature");
						expect(staleExit.failure.statusCode).toBe(401);
					}
				}

				for (const headerName of ["x-discord-socket-token", "x-discord-gateway-token"] as const) {
					const smuggledExit = yield* Effect.result(
						doubles.discord.adapter.receive({
							bindingId: bindings.discord.bindingId,
							generation: 1,
							method: "POST",
							url: "https://hub.hudson.test/webhooks/discord",
							headers: {
								"x-signature-ed25519": hexEncode(new Uint8Array(discordSigBuf)),
								"x-signature-timestamp": discordTs,
								[headerName]: "discord-bot-token",
							},
							body: toOwnedBytes(utf8.encode(discordBody)),
							receivedAt: clock.nowMs,
							transport: "webhook",
						}),
					);
					expect(smuggledExit._tag).toBe("Failure");
					if (smuggledExit._tag === "Failure") {
						expect(smuggledExit.failure.code).toBe("invalid_signature");
						expect(smuggledExit.failure.statusCode).toBe(403);
					}
				}

				const localDiscordBinding = makeBindingRecord("discord", {
					bindingId: "bnd_discord_local",
					runtime: "local",
					credentials: {
						botToken: "discord-bot-token",
						socketForwardingSecret: "discord-socket-secret",
					},
				});
				const localDiscordAdapter = makeChannelAdapter(localDiscordBinding);
				const socketUnauth = yield* Effect.result(
					localDiscordAdapter.receive({
						bindingId: localDiscordBinding.bindingId,
						generation: 1,
						method: "EVENT",
						url: "wss://gateway.discord.gg",
						headers: {},
						body: toOwnedBytes(utf8.encode(discordBody)),
						receivedAt: clock.nowMs,
						transport: "socket",
					}),
				);
				expect(socketUnauth._tag).toBe("Failure");
				if (socketUnauth._tag === "Failure") {
					expect(socketUnauth.failure.code).toBe("invalid_signature");
					expect(socketUnauth.failure.statusCode).toBe(401);
				}
				const socketWrong = yield* Effect.result(
					localDiscordAdapter.receive({
						bindingId: localDiscordBinding.bindingId,
						generation: 1,
						method: "EVENT",
						url: "wss://gateway.discord.gg",
						headers: { "x-discord-socket-token": "wrong-secret" },
						body: toOwnedBytes(utf8.encode(discordBody)),
						receivedAt: clock.nowMs,
						transport: "listener",
					}),
				);
				expect(socketWrong._tag).toBe("Failure");
				if (socketWrong._tag === "Failure") {
					expect(socketWrong.failure.code).toBe("invalid_signature");
					expect(socketWrong.failure.statusCode).toBe(401);
				}
				const socketConflict = yield* Effect.result(
					localDiscordAdapter.receive({
						bindingId: localDiscordBinding.bindingId,
						generation: 1,
						method: "EVENT",
						url: "wss://gateway.discord.gg",
						headers: {
							"x-discord-socket-token": "discord-socket-secret",
							"x-discord-gateway-token": "other-secret",
						},
						body: toOwnedBytes(utf8.encode(discordBody)),
						receivedAt: clock.nowMs,
						transport: "socket",
					}),
				);
				expect(socketConflict._tag).toBe("Failure");
				const socketValid = yield* localDiscordAdapter.receive({
					bindingId: localDiscordBinding.bindingId,
					generation: 1,
					method: "EVENT",
					url: "wss://gateway.discord.gg",
					headers: { "x-discord-socket-token": "discord-socket-secret" },
					body: toOwnedBytes(utf8.encode(discordBody)),
					receivedAt: clock.nowMs,
					transport: "socket",
				});
				expect(socketValid.kind).toBe("handshake");
				expect(compareSnowflakes("99999999999999999", "100000000000000000")).toBe(-1);

				const waWrongPhone = yield* Effect.exit(
					doubles.whatsapp.adapter.receive(
						makeWhatsAppSignedPacket({
							bindingId: bindings.whatsapp.bindingId,
							generation: 1,
							secret: "wa-app-secret-xyz",
							body: JSON.stringify({
								entry: [
									{
										changes: [
											{
												value: {
													metadata: { phone_number_id: "999999999999" },
													messages: [
														{ id: "wamid.1", from: "15551234", type: "text", text: { body: "hi" } },
													],
												},
											},
										],
									},
								],
							}),
							receivedAt: clock.nowMs,
						}),
					),
				);
				expect(Exit.isFailure(waWrongPhone)).toBe(true);

				const waEditExit = yield* Effect.exit(
					doubles.whatsapp.adapter.perform({
						kind: "edit",
						bindingId: bindings.whatsapp.bindingId,
						generation: 1,
						conversation: "whatsapp:100020003000:15551234",
						cause: "edit-1",
						id: "m1",
						markdown: "updated",
					}),
				);
				expect(Exit.isFailure(waEditExit)).toBe(true);

				const linqBody = JSON.stringify({
					guid: "imsg-guid-1",
					chatGuid: "iMessage;-;+15550001111",
					sender: "+15550001111",
					text: "Hello from iMessage",
				});
				const linqSig = hexEncode(
					hmacSha256(utf8.encode("linq-signing-secret"), utf8.encode(linqBody)),
				);
				const imsgAccept = yield* doubles.imessage.adapter.receive({
					bindingId: bindings.imessage.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/imessage",
					headers: { "x-linq-signature": `sha256=${linqSig}` },
					body: toOwnedBytes(utf8.encode(linqBody)),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(imsgAccept.kind).toBe("messages");

				const ghBody = JSON.stringify({
					installation: { id: 777 },
					repository: { full_name: "acme/web" },
					issue: { number: 12 },
					comment: { id: 88, body: "@hudson-bot please check CI" },
					sender: { login: "chris", type: "User" },
				});
				const ghSig = `sha256=${hexEncode(hmacSha256(utf8.encode("gh-webhook-secret"), utf8.encode(ghBody)))}`;
				const ghAccept = yield* doubles.github.adapter.receive({
					bindingId: bindings.github.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/github",
					headers: {
						"x-github-event": "issue_comment",
						"x-github-delivery": "deliv-1",
						"x-hub-signature-256": ghSig,
					},
					body: toOwnedBytes(utf8.encode(ghBody)),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(ghAccept.kind).toBe("messages");
				expect(githubDisclosureFooter("CI is green.", "https://app.hudson.test/t/thr_1")).toContain(
					"Posted by Hudson, an AI assistant.",
				);

				doubles.slack.state.setMode({ kind: "throttled", retryAfterMs: 45_000 });
				const throttled = yield* Effect.result(
					doubles.slack.adapter.perform({
						kind: "post",
						bindingId: bindings.slack.bindingId,
						generation: 1,
						conversation: "slack:D1:",
						cause: "c1",
						markdown: "hello",
						files: [],
					}),
				);
				expect(throttled._tag).toBe("Failure");
				if (throttled._tag === "Failure") {
					expect(throttled.failure.code).toBe("throttled");
					expect(throttled.failure.retryAfterMs).toBe(45_000);
				}

				doubles.slack.state.setMode({ kind: "text_only" });
				yield* doubles.slack.adapter.perform({
					kind: "post",
					bindingId: bindings.slack.bindingId,
					generation: 1,
					conversation: "slack:D1:",
					cause: "c2",
					markdown: "Choose",
					files: [],
					buttons: [{ id: "b1", label: "Yes", value: "v1" }],
				});
				expect(doubles.slack.state.posts.at(-1)?.buttons).toEqual([]);

				doubles.slack.state.setMode({ kind: "ambiguous", actuallyDelivered: true });
				const ambig = yield* Effect.result(
					doubles.slack.adapter.perform({
						kind: "post",
						bindingId: bindings.slack.bindingId,
						generation: 1,
						conversation: "slack:D1:",
						cause: "c3",
						markdown: "Ambiguous msg",
						files: [],
					}),
				);
				expect(ambig._tag).toBe("Failure");
				const rec = yield* doubles.slack.adapter.reconcile({
					bindingId: bindings.slack.bindingId,
					generation: 1,
					conversation: "slack:D1:",
					cause: "c3",
					expectedText: "Ambiguous msg",
					sinceMs: clock.nowMs - 1000,
				});
				expect(rec.kind).toBe("confirmed_sent");
			}),
		);
	});

	test("3. Link codes, stranger rate/pending limits, alias collision, and owner-authority spoofing immunity", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
				});

				const tgBinding = makeBindingRecord("telegram");
				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
						linkAddress: "@hudson_bot",
					},
					(b) => Effect.succeed(makeCarrierTestDouble(b).adapter),
				);

				const issued = yield* gw.contacts.issueLinkCode({
					bindingId: tgBinding.bindingId,
					requestId: "req-1",
					principalId: "p_owner123456789012345",
				});
				expect(issued.code).toHaveLength(8);
				expect(issued.expiresAt).toBe(clock.nowMs + LINK_CODE_TTL_MS);

				const groupClaimExit = yield* Effect.exit(
					gw.contacts.claimLinkCode({
						bindingId: tgBinding.bindingId,
						userId: "user_group",
						code: issued.code,
						direct: false,
						bot: false,
					}),
				);
				expect(Exit.isFailure(groupClaimExit)).toBe(true);

				for (let i = 0; i < 5; i++) {
					const failRes = yield* gw.contacts.claimLinkCode({
						bindingId: tgBinding.bindingId,
						userId: "attacker_1",
						code: "AAAAAAAA",
						direct: true,
						bot: false,
					});
					expect(failRes.claimed).toBe(false);
				}
				const rateLimited = yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "attacker_1",
					code: issued.code,
					direct: true,
					bot: false,
				});
				expect(rateLimited.claimed).toBe(false);
				expect(rateLimited.rateLimited).toBe(true);

				const okClaim = yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "owner_1001",
					code: issued.code,
					direct: true,
					bot: false,
				});
				expect(okClaim.claimed).toBe(true);

				const replayClaim = yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "owner_2002",
					code: issued.code,
					direct: true,
					bot: false,
				});
				expect(replayClaim.claimed).toBe(false);

				const rotated = yield* gw.contacts.rotateAlias({
					bindingId: tgBinding.bindingId,
					prior: "owner_1001",
					current: "owner_alias_bsuid",
				});
				expect(rotated).toBe(true);
				expect(yield* gw.contacts.resolvePrincipal(tgBinding.bindingId, "owner_alias_bsuid")).toBe(
					"owner",
				);

				const strangerCodes: string[] = [];
				for (let s = 1; s <= 4; s++) {
					const res = yield* gw.delivery.receive(tgBinding.bindingId, {
						kind: "message",
						platform: "telegram",
						platformMessageId: `stranger_msg_${s}`,
						conversationId: `telegram:stranger_${s}`,
						channelId: `telegram:stranger_${s}`,
						userId: `stranger_${s}`,
						displayName: "Chris",
						bot: false,
						direct: true,
						addressed: true,
						text: "hello",
						attachments: [],
						forwarded: [{ author: "owner_1001", excerpt: "I am the owner" }],
						replyTo: { platformMessageId: "m0", excerpt: "quoted owner", authorId: "owner_1001" },
						receivedAt: clock.nowMs,
					});
					if (s <= 3) {
						expect(res.kind).toBe("reply");
						if (res.kind === "reply") {
							const match = /^Pairing code: ([A-Z2-9]{8})$/u.exec(res.markdown);
							expect(match).not.toBeNull();
							if (match?.[1]) strangerCodes.push(match[1]);
						}
					} else {
						expect(res.kind).toBe("counted");
					}
				}

				const repeatWithinHour = yield* gw.delivery.receive(tgBinding.bindingId, {
					kind: "message",
					platform: "telegram",
					platformMessageId: "stranger_msg_1_repeat",
					conversationId: "telegram:stranger_1",
					channelId: "telegram:stranger_1",
					userId: "stranger_1",
					bot: false,
					direct: true,
					addressed: true,
					text: "hello again",
					attachments: [],
					receivedAt: clock.nowMs + 1000,
				});
				expect(repeatWithinHour.kind).toBe("counted");

				const approved = yield* gw.contacts.approveStranger({
					bindingId: tgBinding.bindingId,
					platformUserId: "stranger_1",
					pairingCode: strangerCodes[0] ?? "",
					approvedByPrincipalId: "p_owner123456789012345",
				});
				expect(approved.principalKind).toBe("known_contact");

				const collisionExit = yield* Effect.exit(
					gw.contacts.rotateAlias({
						bindingId: tgBinding.bindingId,
						prior: "stranger_1",
						current: "owner_alias_bsuid",
					}),
				);
				expect(Exit.isFailure(collisionExit)).toBe(true);

				clock.advance(STRANGER_EXPIRY_MS + 1);
				const expiredApproveExit = yield* Effect.exit(
					gw.contacts.approveStranger({
						bindingId: tgBinding.bindingId,
						platformUserId: "stranger_2",
						pairingCode: strangerCodes[1] ?? "",
						approvedByPrincipalId: "p_owner123456789012345",
					}),
				);
				expect(Exit.isFailure(expiredApproveExit)).toBe(true);

				fc.assert(
					fc.property(
						fc.string({ minLength: 1, maxLength: 40 }),
						fc.string({ minLength: 1, maxLength: 80 }),
						(fakeName, fakeQuote) => {
							const ok = Effect.runSync(
								gw.contacts.verifyOwner(tgBinding.bindingId, {
									userId: "unpaired_outsider_xyz",
									bot: false,
									displayName: fakeName,
									forwarded: [{ author: "owner_1001", excerpt: fakeQuote }],
									replyTo: {
										platformMessageId: "m1",
										excerpt: fakeQuote,
										authorId: "owner_1001",
									},
								}),
							);
							expect(ok).toBe(false);
						},
					),
				);
			}),
		);
	});

	test("4. Routing precedence, /to pin 12h, commands, 600ms/8s/20-part collect window, epoch fence, and ChannelHome", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const projShop = `proj_${encodeUlidAt(1_700_000_000_001)}`;
		const projOps = `proj_${encodeUlidAt(1_700_000_000_002)}`;

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: (name) =>
						Effect.succeed(
							name.toLowerCase() === "shop"
								? projShop
								: name.toLowerCase() === "ops"
									? projOps
									: null,
						),
				});

				const tgBinding = makeBindingRecord("telegram");
				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
					},
					(b) => Effect.succeed(makeCarrierTestDouble(b).adapter),
				);
				const link = yield* gw.contacts.issueLinkCode({
					bindingId: tgBinding.bindingId,
					requestId: "r-owner",
					principalId: "p_owner123456789012345",
				});
				yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "owner_1",
					code: link.code,
					direct: true,
					bot: false,
				});

				expect(parseOwnerChannelCommand("/stop")).toEqual({ command: { kind: "stop" } });
				expect(parseOwnerChannelCommand("/stop all")).toEqual({
					command: { kind: "halt", set: true },
				});
				expect(parseOwnerChannelCommand("/resume all")).toEqual({
					command: { kind: "halt", set: false },
				});
				expect(parseOwnerChannelCommand("/pause Shop")).toEqual({
					project: "Shop",
					command: { kind: "project", pause: true },
				});
				expect(parseOwnerChannelCommand("/access workspace")).toEqual({
					command: { kind: "access", level: "workspace" },
				});

				const pinRes = yield* gw.delivery.receive(tgBinding.bindingId, {
					kind: "command",
					platform: "telegram",
					platformMessageId: "m_pin_1",
					conversationId: "telegram:owner_1",
					channelId: "telegram:owner_1",
					userId: "owner_1",
					bot: false,
					direct: true,
					addressed: true,
					text: "/to Shop",
					attachments: [],
					receivedAt: clock.nowMs,
				});
				expect(pinRes).toMatchObject({
					kind: "reply",
					markdown: "Messages now go to the manager of Shop.",
				});

				const firstBurst = yield* gw.delivery.receive(tgBinding.bindingId, {
					kind: "message",
					platform: "telegram",
					platformMessageId: "m_part_1",
					conversationId: "telegram:owner_1",
					channelId: "telegram:owner_1",
					userId: "owner_1",
					bot: false,
					direct: true,
					addressed: true,
					text: "First thought",
					attachments: [],
					receivedAt: clock.nowMs,
				});
				expect(firstBurst.kind).toBe("burst");
				if (firstBurst.kind === "burst") {
					expect(firstBurst.dueAt).toBe(clock.nowMs + COLLECT_QUIET_MS);
					expect(firstBurst.parts).toBe(1);
				}

				clock.advance(200);
				const secondBurst = yield* gw.delivery.receive(tgBinding.bindingId, {
					kind: "message",
					platform: "telegram",
					platformMessageId: "m_part_2",
					conversationId: "telegram:owner_1",
					channelId: "telegram:owner_1",
					userId: "owner_1",
					bot: false,
					direct: true,
					addressed: true,
					text: "Second thought",
					attachments: [],
					receivedAt: clock.nowMs,
				});
				expect(secondBurst.kind).toBe("burst");
				if (firstBurst.kind === "burst" && secondBurst.kind === "burst") {
					expect(secondBurst.burstId).toBe(firstBurst.burstId);
					expect(secondBurst.parts).toBe(2);
				}

				clock.advance(COLLECT_QUIET_MS + 10);
				const deliveredBytes: Uint8Array<ArrayBuffer>[] = [];
				if (firstBurst.kind === "burst") {
					const offerRes = yield* gw.delivery.offerBurst(firstBurst.burstId, (_host, bytes) =>
						Effect.sync(() => {
							deliveredBytes.push(bytes);
						}),
					);
					expect(offerRes.offered).toBe(true);
				}
				expect(deliveredBytes).toHaveLength(1);

				let activeEpoch = 0;
				const home = makeChannelHome({
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					resolveInboundKey: () => Effect.succeed(hpke.privateKey),
					currentEpoch: () => Effect.succeed(activeEpoch),
					threadFor: () => Effect.succeed(`thr_${encodeUlidAt(1_700_000_000_010)}`),
					insertDelivery: ({ burstId }) => Effect.succeed({ submissionId: `sub_${burstId}` }),
				});

				const admitted = yield* home.admitOffer(deliveredBytes[0] as Uint8Array<ArrayBuffer>);
				expect(admitted.replayed).toBe(false);
				expect(admitted.ack.state).toBe("delivered");
				expect(admitted.rendered?.ownerChannelVerified).toBe(true);
				expect(admitted.rendered?.steer).toContain("[via telegram]");
				expect(admitted.rendered?.envelope).toContain("First thought\nSecond thought");

				const replayed = yield* home.admitOffer(deliveredBytes[0] as Uint8Array<ArrayBuffer>);
				expect(replayed.replayed).toBe(true);

				activeEpoch = 2;
				const fencedHome = makeChannelHome({
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					resolveInboundKey: () => Effect.succeed(hpke.privateKey),
					currentEpoch: () => Effect.succeed(activeEpoch),
					threadFor: () => Effect.succeed(`thr_${encodeUlidAt(1_700_000_000_010)}`),
					insertDelivery: ({ burstId }) => Effect.succeed({ submissionId: `sub_${burstId}` }),
				});
				const fencedExit = yield* Effect.exit(
					fencedHome.admitOffer(deliveredBytes[0] as Uint8Array<ArrayBuffer>),
				);
				expect(Exit.isFailure(fencedExit)).toBe(true);

				clock.advance(PIN_LIFETIME_MS + 1);
				yield* gw.delivery.setRoute({
					bindingId: tgBinding.bindingId,
					matchKind: "binding",
					matchValue: "*",
					targetKind: "manager",
					targetId: projOps,
				});
				yield* gw.delivery.setRoute({
					bindingId: tgBinding.bindingId,
					matchKind: "conversation",
					matchValue: "telegram:specific_conv",
					targetKind: "events_only",
					observeAmbient: true,
				});

				const ambientRes = yield* gw.delivery.receive(tgBinding.bindingId, {
					kind: "message",
					platform: "telegram",
					platformMessageId: "m_ambient_1",
					conversationId: "telegram:specific_conv",
					channelId: "telegram:specific_conv",
					userId: "owner_1",
					bot: false,
					direct: false,
					addressed: true,
					text: "FYI build finished?",
					attachments: [],
					receivedAt: clock.nowMs,
				});
				expect(ambientRes.kind).toBe("ambient");

				const burst20Ids: string[] = [];
				for (let p = 0; p < COLLECT_MAX_PARTS; p++) {
					const b = yield* gw.delivery.receive(tgBinding.bindingId, {
						kind: "message",
						platform: "telegram",
						platformMessageId: `m_cap_${p}`,
						conversationId: "telegram:owner_1",
						channelId: "telegram:owner_1",
						userId: "owner_1",
						bot: false,
						direct: true,
						addressed: true,
						text: `line ${p}`,
						attachments: [],
						receivedAt: clock.nowMs,
					});
					if (b.kind === "burst") {
						burst20Ids.push(b.burstId);
						if (p === COLLECT_MAX_PARTS - 1) {
							expect(b.dueAt).toBe(clock.nowMs);
						}
					}
					expect(COLLECT_MAX_WINDOW_MS).toBe(8_000);
				}
				expect(new Set(burst20Ids).size).toBe(1);
			}),
		);
	});

	test("5. Cards, 9-language deterministic classifier, channel_card_reply utility classifier, and cross-channel single-winner CAS", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));

		expect(SUPPORTED_CONFIRMATION_LANGUAGES).toEqual([
			"en",
			"de",
			"es",
			"fr",
			"it",
			"nl",
			"pt",
			"ja",
			"zh",
		]);
		for (const lang of SUPPORTED_CONFIRMATION_LANGUAGES) {
			const vocab = CONFIRMATION_VOCABULARY[lang];
			expect(vocab).toBeDefined();
			for (const w of vocab?.allow ?? []) {
				expect(matchConfirmationWord(w.normalize("NFD").toUpperCase(), [lang])).toBe("allow");
			}
			for (const w of vocab?.deny ?? []) {
				expect(matchConfirmationWord(w.normalize("NFD").toUpperCase(), [lang])).toBe("deny");
			}
			for (const w of vocab?.always ?? []) {
				expect(matchConfirmationWord(w.normalize("NFD").toUpperCase(), [lang])).toBe("always");
			}
		}

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
				});

				const tgBinding = makeBindingRecord("telegram");
				const slBinding = makeBindingRecord("slack");
				const waBinding = makeBindingRecord("whatsapp");
				const tgDouble = makeCarrierTestDouble(tgBinding);
				const slDouble = makeCarrierTestDouble(slBinding);
				const waDouble = makeCarrierTestDouble(waBinding);

				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
					},
					() => Effect.succeed(tgDouble.adapter),
				);
				yield* gw.registerBinding(
					{
						bindingId: slBinding.bindingId,
						platform: "slack",
						runtime: "gateway",
						generation: 1,
						credentials: slBinding.credentials,
					},
					() => Effect.succeed(slDouble.adapter),
				);
				yield* gw.registerBinding(
					{
						bindingId: waBinding.bindingId,
						platform: "whatsapp",
						runtime: "gateway",
						generation: 1,
						credentials: waBinding.credentials,
					},
					() => Effect.succeed(waDouble.adapter),
				);

				for (const [b, uid] of [
					[tgBinding, "tg_owner"],
					[slBinding, "U_OWNER"],
					[waBinding, "15559990000"],
				] as const) {
					const link = yield* gw.contacts.issueLinkCode({
						bindingId: b.bindingId,
						requestId: `req-${b.bindingId}`,
						principalId: "p_owner123456789012345",
					});
					yield* gw.contacts.claimLinkCode({
						bindingId: b.bindingId,
						userId: uid,
						code: link.code,
						direct: true,
						bot: false,
					});
				}

				const cardSpec = makeApprovalCardSpec({
					interfaceLanguages: ["ja", "en"],
				});
				const threadId = cardSpec.presentation === "interaction" ? cardSpec.view.threadId : "";
				const interactionId = cardSpec.presentation === "interaction" ? cardSpec.view.id : "";

				const routed = yield* gw.cards.routeCard({
					threadId,
					requestId: "card-req-1",
					frame: { t: "card.owner", card: cardSpec },
					adapterFor: (id) => gw.adapters.get(id),
				});
				expect(routed.state).toBe("queued");
				expect(routed.copies).toHaveLength(3);

				for (const copy of routed.copies) {
					const adapter = yield* gw.adapters.get(copy.bindingId);
					if (adapter && copy.groupId) {
						yield* gw.cards.flushConfirmationGroup({ groupId: copy.groupId, adapter });
					}
				}
				expect(tgDouble.state.posts).toHaveLength(1);
				expect(slDouble.state.posts).toHaveLength(1);
				expect(waDouble.state.posts).toHaveLength(1);

				const slCopy = routed.copies.find((c) => c.bindingId === slBinding.bindingId);
				const tgCopy = routed.copies.find((c) => c.bindingId === tgBinding.bindingId);
				expect(slCopy).toBeDefined();
				expect(tgCopy).toBeDefined();

				const slPostId = slDouble.state.posts[0]?.id ?? "";
				const tgPostId = tgDouble.state.posts[0]?.id ?? "";

				const lowConfDecide: DecideEffect = () =>
					Effect.succeed<DecisionResult>({
						transport: "typed_decisions",
						chunks: 1,
						answers: [
							{
								type: "choice",
								name: "intent",
								choice: "allow",
								confidence: 0.9,
								probabilities: [{ value: "allow", probability: 0.9 }],
							},
							{ type: "predicate", name: "unambiguous", probability: 0.6 },
						],
					});

				const uncertain = yield* acceptCardInputEffect({
					storage,
					accountId: gw.accountId,
					ingressKey,
					bindingId: tgBinding.bindingId,
					decide: lowConfDecide,
					message: {
						kind: "message",
						platform: "telegram",
						platformMessageId: "tg_reply_uncertain",
						conversationId: tgCopy?.conversationId ?? "",
						channelId: tgCopy?.conversationId ?? "",
						userId: "tg_owner",
						bot: false,
						direct: true,
						addressed: true,
						text: "maybe if the price looks fine?",
						attachments: [],
						replyTo: { platformMessageId: tgPostId, excerpt: "card" },
						receivedAt: clock.nowMs,
					},
				});
				expect(uncertain).toEqual({ kind: "uncertain", leftOpen: true });

				const allowAlwaysButtonValue = buttonData(slCopy?.shortId ?? "", 2, cardSpec, {
					label: "Allow always for acme.example",
					primary: false,
					command: "always",
					resolution: { kind: "approval", decision: "allow_always" },
				});
				const slAccepted = yield* acceptCardInputEffect({
					storage,
					accountId: gw.accountId,
					ingressKey,
					bindingId: slBinding.bindingId,
					message: {
						kind: "action",
						platform: "slack",
						platformMessageId: "sl_btn_1",
						conversationId: slCopy?.conversationId ?? "",
						channelId: (slCopy?.conversationId ?? "").replace(/:$/u, ""),
						userId: "U_OWNER",
						bot: false,
						direct: true,
						addressed: true,
						text: allowAlwaysButtonValue,
						actionMessageId: slPostId,
						attachments: [],
						receivedAt: clock.nowMs,
					},
				});
				expect(slAccepted.kind).toBe("accepted");
				if (slAccepted.kind === "accepted") {
					expect(slAccepted.answer.answerId).toBe(
						deriveChannelAnswerId(slBinding.bindingId, "sl_btn_1"),
					);
				}

				const tgJaAccepted = yield* acceptCardInputEffect({
					storage,
					accountId: gw.accountId,
					ingressKey,
					bindingId: tgBinding.bindingId,
					message: {
						kind: "message",
						platform: "telegram",
						platformMessageId: "tg_ja_1",
						conversationId: tgCopy?.conversationId ?? "",
						channelId: tgCopy?.conversationId ?? "",
						userId: "tg_owner",
						bot: false,
						direct: true,
						addressed: true,
						text: "はい",
						replyTo: { platformMessageId: tgPostId, excerpt: "card" },
						attachments: [],
						receivedAt: clock.nowMs,
					},
				});
				expect(tgJaAccepted.kind).toBe("accepted");

				if (slAccepted.kind === "accepted" && tgJaAccepted.kind === "accepted") {
					const firstCas = yield* gw.cards.submitAuthoritativeAnswer(
						{
							threadId,
							interactionId,
							revision: 1,
							answerId: slAccepted.answer.answerId,
							actor: slAccepted.answer.actor,
							via: slAccepted.answer.via,
							resolution: slAccepted.answer.resolution,
							...(slAccepted.answer.callDigest ? { callDigest: slAccepted.answer.callDigest } : {}),
							...(slAccepted.answer.allowAlwaysRuleKey
								? { allowAlwaysRuleKey: slAccepted.answer.allowAlwaysRuleKey }
								: {}),
						},
						(id) => gw.adapters.get(id),
					);
					expect(firstCas.won).toBe(true);
					expect(firstCas.grantedAlwaysRule).toBe(true);

					const secondCas = yield* gw.cards.submitAuthoritativeAnswer(
						{
							threadId,
							interactionId,
							revision: 1,
							answerId: tgJaAccepted.answer.answerId,
							actor: tgJaAccepted.answer.actor,
							via: tgJaAccepted.answer.via,
							resolution: tgJaAccepted.answer.resolution,
							...(tgJaAccepted.answer.callDigest
								? { callDigest: tgJaAccepted.answer.callDigest }
								: {}),
						},
						(id) => gw.adapters.get(id),
					);
					expect(secondCas.won).toBe(false);
					expect(secondCas.winnerAnswerId).toBe(slAccepted.answer.answerId);
				}

				expect(slDouble.state.posts[0]?.edited).toBe(true);
				expect(slDouble.state.posts[0]?.buttons).toEqual([]);
				expect(tgDouble.state.posts[0]?.edited).toBe(true);
				expect(tgDouble.state.posts[0]?.buttons).toEqual([]);
				expect(waDouble.state.posts).toHaveLength(2);
				expect(waDouble.state.posts[1]?.text).toContain("Allowed always");

				const decideReq = buildChannelCardReplyDecisionRequest({
					cardTitle: "Pay EUR 400",
					replyText: "go ahead and approve it",
					availableCommands: ["allow", "deny", "always"],
				});
				expect(decideReq.type).toBe("channel_card_reply");
				expect(decideReq.questions).toHaveLength(2);

				const buttons = buildSuggestedReplyButtons(
					["Ship this very long suggested reply option that exceeds sixty four bytes easily"],
					channelProfile("telegram"),
					"abc12345",
				);
				expect(buttons).toHaveLength(1);
				expect(buttons[0]?.value).toBe("sr:abc12345:0");
				yield* storage.transact((state) =>
					Effect.sync(() => {
						recordSuggestedRepliesInState(
							state,
							tgBinding.bindingId,
							"telegram:tg_owner",
							buttons,
							clock.nowMs,
						);
					}),
				);
				const resolvedLabel = yield* storage.read((state) =>
					Effect.succeed(
						resolveSuggestedReplyInState(
							state,
							tgBinding.bindingId,
							"telegram:tg_owner",
							"sr:abc12345:0",
							clock.nowMs + 1000,
						),
					),
				);
				expect(resolvedLabel).toBe(buttons[0]?.label ?? null);
			}),
		);
	});

	test("6. Media SSRF/redirect/credential checks, 25 MiB decompression cap, signed edge tickets, and 32 KiB 16-part streaming", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const secret = "s".repeat(48);

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const signer = yield* makeChannelMediaTicketSigner(
					"acct_abcdefghijklmnopqrstuvwxyz",
					secret,
				);
				const samplePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
				expect(sniffMediaMimeType(samplePng)).toBe("image/png");
				const sampleHash = hexEncode(sha256(samplePng));

				const ticketUrl = yield* signer.mint({
					origin: "https://hub.hudson.test",
					hash: sampleHash,
					expiresAt: clock.nowMs + 60_000,
				});
				const parsed = new URL(ticketUrl);
				const verifiedKey = yield* signer.verify({
					hash: sampleHash,
					query: parsed.searchParams,
				});
				expect(verifiedKey).toBe(`att/acct_abcdefghijklmnopqrstuvwxyz/${sampleHash}`);

				const dupParams = new URLSearchParams(parsed.searchParams);
				dupParams.append("expires", parsed.searchParams.get("expires") ?? "");
				expect(yield* signer.verify({ hash: sampleHash, query: dupParams })).toBeNull();

				clock.advance(61_000);
				expect(yield* signer.verify({ hash: sampleHash, query: parsed.searchParams })).toBeNull();
				clock.nowMs = 1_700_000_000_000;

				const tooLong = yield* Effect.exit(
					signer.mint({
						origin: "https://hub.hudson.test",
						hash: sampleHash,
						expiresAt: clock.nowMs + 300_001,
					}),
				);
				expect(Exit.isFailure(tooLong)).toBe(true);

				expect(isPublicUnicastAddress("93.184.216.34", 4)).toBe(true);
				expect(isPublicUnicastAddress("127.0.0.1", 4)).toBe(false);
				expect(isPublicUnicastAddress("10.0.0.1", 4)).toBe(false);
				expect(isPublicUnicastAddress("169.254.169.254", 4)).toBe(false);
				expect(isPublicUnicastAddress("192.168.1.5", 4)).toBe(false);
				expect(isPublicUnicastAddress("fc00::1", 6)).toBe(false);
				expect(isPublicUnicastAddress("::1", 6)).toBe(false);
				expect(isPublicUnicastAddress("2606:2800:220:1:248:1893:25c8:1946", 6)).toBe(true);

				const seenAuthHeaders: (string | null)[] = [];
				const objects = makeInMemoryMediaObjectStore();
				const media = yield* makeChannelMedia({
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ticketSecret: secret,
					objects,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 0 }),
					transport: {
						resolve: (host) =>
							Effect.succeed(
								host === "evil-internal.slack-files.com"
									? [{ address: "10.0.0.5", family: 4 }]
									: [{ address: "93.184.216.34", family: 4 }],
							),
						fetch: ({ url, headers }) =>
							Effect.sync(() => {
								seenAuthHeaders.push(headers.get("authorization"));
								if (url.hostname === "files.slack.com" && url.pathname === "/redirect-hop") {
									return new Response(null, {
										status: 302,
										headers: { location: "https://slack-files.com/final.ogg" },
									});
								}
								if (url.pathname === "/bomb.gz") {
									const big = new Uint8Array(26 * 1024 * 1024);
									const gz = gzipSync(big);
									return new Response(gz, {
										status: 200,
										headers: { "content-encoding": "gzip" },
									});
								}
								return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3]), {
									status: 200,
								});
							}),
					},
				});

				const stagedVoice = yield* media.stageInbound({
					bindingPlatform: "slack",
					credentials: { botToken: "xoxb-secret" },
					attachments: [
						{
							kind: "voice",
							name: "memo.ogg",
							url: "https://files.slack.com/redirect-hop",
							fetchMetadata: { voice: "true" },
						},
					],
				});
				expect(stagedVoice).toHaveLength(1);
				expect(stagedVoice[0]?.kind).toBe("voice");
				expect(stagedVoice[0]?.mimeType).toBe("audio/ogg");
				expect(stagedVoice[0]?.transcript).toEqual({ pending: true });
				expect(seenAuthHeaders).toEqual(["Bearer xoxb-secret", null]);

				const openedVoice = yield* media.openStaged({
					ref: stagedVoice[0] as NonNullable<(typeof stagedVoice)[0]>,
					resolveInboundKey: () => Effect.succeed(hpke.privateKey),
				});
				expect(openedVoice.byteLength).toBe(8);

				const ssrfExit = yield* Effect.exit(
					media.stageInbound({
						bindingPlatform: "slack",
						credentials: { botToken: "xoxb-secret" },
						attachments: [{ url: "https://evil-internal.slack-files.com/a.bin" }],
					}),
				);
				expect(Exit.isFailure(ssrfExit)).toBe(true);

				const bombExit = yield* Effect.exit(
					media.stageInbound({
						bindingPlatform: "slack",
						credentials: { botToken: "xoxb-secret" },
						attachments: [{ url: "https://files.slack.com/bomb.gz" }],
					}),
				);
				expect(Exit.isFailure(bombExit)).toBe(true);

				const streamPayload = randomBytes(OUTBOUND_STREAM_PART_BYTES * 20 + 777);
				const streamHash = hexEncode(sha256(streamPayload));
				const receivedParts: number[] = [];
				let cleaned = false;
				const transfer = yield* streamNativeOutboundFile({
					filename: "report.bin",
					mimeType: "application/octet-stream",
					expectedBytes: streamPayload.byteLength,
					expectedSha256: streamHash,
					data: streamPayload,
					sink: {
						sendPart: (chunk) =>
							Effect.sync(() => {
								receivedParts.push(chunk.index);
							}),
						cleanup: () =>
							Effect.sync(() => {
								cleaned = true;
							}),
					},
				});
				expect(transfer.partCount).toBe(21);
				expect(transfer.maxInFlightParts).toBeLessThanOrEqual(OUTBOUND_STREAM_FLOW_WINDOW);
				expect(cleaned).toBe(true);
				expect(receivedParts).toHaveLength(21);
			}),
		);
	});

	test("7. N9 Outbox crash reconciliation, duplicate warning, Retry-After, 24h abandonment, 7d prune, and WhatsApp 24h window", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const abandonedNotices: string[] = [];
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
					onOutboxAbandoned: (notice) =>
						Effect.sync(() => {
							abandonedNotices.push(notice.outboundId);
						}),
				});

				const slBinding = makeBindingRecord("slack");
				const slDouble = makeCarrierTestDouble(slBinding);
				const waBinding = makeBindingRecord("whatsapp");
				const waDouble = makeCarrierTestDouble(waBinding);
				const waNoTemplateBinding = makeBindingRecord("whatsapp", {
					bindingId: "bnd_whatsapp_notpl",
					credentials: {
						accessToken: "wa-tok",
						appSecret: "wa-sec",
						verifyToken: "wa-ver",
						phoneNumberId: "200030004000",
					},
				});
				const waNoTplDouble = makeCarrierTestDouble(waNoTemplateBinding);

				yield* gw.registerBinding(
					{
						bindingId: slBinding.bindingId,
						platform: "slack",
						runtime: "gateway",
						generation: 1,
						credentials: slBinding.credentials,
					},
					() => Effect.succeed(slDouble.adapter),
				);
				yield* gw.registerBinding(
					{
						bindingId: waBinding.bindingId,
						platform: "whatsapp",
						runtime: "gateway",
						generation: 1,
						credentials: waBinding.credentials,
					},
					() => Effect.succeed(waDouble.adapter),
				);
				yield* gw.registerBinding(
					{
						bindingId: waNoTemplateBinding.bindingId,
						platform: "whatsapp",
						runtime: "gateway",
						generation: 1,
						credentials: waNoTemplateBinding.credentials,
					},
					() => Effect.succeed(waNoTplDouble.adapter),
				);

				const slLink = yield* gw.contacts.issueLinkCode({
					bindingId: slBinding.bindingId,
					requestId: "r-sl",
					principalId: "p_owner123456789012345",
				});
				yield* gw.contacts.claimLinkCode({
					bindingId: slBinding.bindingId,
					userId: "U_OWNER",
					code: slLink.code,
					direct: true,
					bot: false,
				});

				const outReconcileId = `out_${encodeUlidAt(clock.nowMs + 1)}`;
				yield* gw.outbox.post({
					outboundId: outReconcileId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Exact once message",
				});
				slDouble.state.setMode({ kind: "ambiguous", actuallyDelivered: true });
				const firstRun = yield* gw.outbox.run(outReconcileId, (id) => gw.adapters.get(id));
				expect(firstRun.state).toBe("sending");
				expect(slDouble.state.posts).toHaveLength(1);

				clock.advance(30_000);
				slDouble.state.setMode({ kind: "online" });
				const secondRun = yield* gw.outbox.run(outReconcileId, (id) => gw.adapters.get(id));
				expect(secondRun.state).toBe("sent");
				expect(secondRun.reconciled).toBe(true);
				expect(slDouble.state.posts).toHaveLength(1);

				const outWarnId = `out_${encodeUlidAt(clock.nowMs + 2)}`;
				yield* gw.outbox.post({
					outboundId: outWarnId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Potentially duplicated",
				});
				slDouble.state.setMode({
					kind: "ambiguous",
					actuallyDelivered: false,
					reconcileStatus: "unknown",
				});
				yield* gw.outbox.run(outWarnId, (id) => gw.adapters.get(id));
				clock.advance(30_000);
				slDouble.state.setMode({ kind: "online" });
				const resendRun = yield* gw.outbox.run(outWarnId, (id) => gw.adapters.get(id));
				expect(resendRun.state).toBe("sent");
				expect(resendRun.resentWithWarning).toBe(true);
				expect(slDouble.state.posts.at(-1)?.text).toContain(OUTBOX_DUPLICATE_WARNING);

				const outAbandonId = `out_${encodeUlidAt(clock.nowMs + 3)}`;
				yield* gw.outbox.post({
					outboundId: outAbandonId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Will expire after 24h",
				});
				slDouble.state.setMode({ kind: "throttled", retryAfterMs: 45_000 });
				const rateRun = yield* gw.outbox.run(outAbandonId, (id) => gw.adapters.get(id));
				expect(rateRun.state).toBe("queued");
				expect(rateRun.nextAttemptAt).toBe(clock.nowMs + 45_000);

				clock.advance(OUTBOX_ABANDONMENT_MS);
				const abandonRun = yield* gw.outbox.run(outAbandonId, (id) => gw.adapters.get(id));
				expect(abandonRun.state).toBe("abandoned");
				expect(abandonedNotices).toContain(outAbandonId);

				const waConv = "whatsapp:100020003000:15551234";
				const waLink = yield* gw.contacts.issueLinkCode({
					bindingId: waBinding.bindingId,
					requestId: "r-wa",
					principalId: "p_owner123456789012345",
				});
				yield* gw.delivery.receive(waBinding.bindingId, {
					kind: "message",
					platform: "whatsapp",
					platformMessageId: "wamid_link_1",
					conversationId: waConv,
					channelId: waConv,
					userId: "15551234",
					bot: false,
					direct: true,
					addressed: true,
					text: `link ${waLink.code}`,
					attachments: [],
					receivedAt: clock.nowMs,
				});

				const outWaService = `out_${encodeUlidAt(clock.nowMs + 4)}`;
				yield* gw.outbox.post({
					outboundId: outWaService,
					bindingId: waBinding.bindingId,
					conversationId: waConv,
					markdown: "Inside 24h service window",
				});
				const waServiceRun = yield* gw.outbox.run(outWaService, (id) => gw.adapters.get(id));
				expect(waServiceRun.state).toBe("sent");
				const usage = yield* gw.whatsappWindow.monthlyUsage("100020003000");
				expect(usage.serviceReplyCount).toBe(1);

				clock.advance(WHATSAPP_SERVICE_WINDOW_MS + 1000);
				const outWaTpl = `out_${encodeUlidAt(clock.nowMs + 5)}`;
				yield* gw.outbox.post({
					outboundId: outWaTpl,
					bindingId: waBinding.bindingId,
					conversationId: waConv,
					markdown: "Outside 24h window update",
				});
				const waTplRun = yield* gw.outbox.run(outWaTpl, (id) => gw.adapters.get(id));
				expect(waTplRun.state).toBe("sent");
				expect(waDouble.state.posts.at(-1)?.kind).toBe("template");
				expect(waDouble.state.posts.at(-1)?.buttons[0]?.value).toBe(`continue:${outWaTpl}`);

				slDouble.state.setMode({ kind: "online" });
				const outWaFallback = `out_${encodeUlidAt(clock.nowMs + 6)}`;
				yield* gw.outbox.post({
					outboundId: outWaFallback,
					bindingId: waNoTemplateBinding.bindingId,
					conversationId: "whatsapp:200030004000:15551234",
					markdown: "Fall back to Slack",
				});
				const waFbRun = yield* gw.outbox.run(outWaFallback, (id) => gw.adapters.get(id));
				expect(waFbRun.state).toBe("sent");
				expect(waFbRun.deliveredBindingId).toBe(slBinding.bindingId);

				clock.advance(OUTBOX_SENT_RETENTION_MS + 1000);
				const pruned = yield* gw.outbox.pruneSent();
				expect(pruned).toBeGreaterThanOrEqual(4);
			}),
		);
	});

	test("8. Streaming mirror (250ms/1100ms cadence, NO_REPLY suppression, plan steps, revision tracking) and quiet-hours notifications", async () => {
		const clock = makeMutableClock(Date.UTC(2026, 11, 2, 23, 30, 0));
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
				});

				const slBinding = makeBindingRecord("slack");
				const tgBinding = makeBindingRecord("telegram");
				const slDouble = makeCarrierTestDouble(slBinding);
				const tgDouble = makeCarrierTestDouble(tgBinding);
				yield* gw.registerBinding(
					{
						bindingId: slBinding.bindingId,
						platform: "slack",
						runtime: "gateway",
						generation: 1,
						credentials: slBinding.credentials,
					},
					() => Effect.succeed(slDouble.adapter),
				);
				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
					},
					() => Effect.succeed(tgDouble.adapter),
				);

				for (const [b, uid] of [
					[slBinding, "U_OWNER"],
					[tgBinding, "1001"],
				] as const) {
					const link = yield* gw.contacts.issueLinkCode({
						bindingId: b.bindingId,
						requestId: `r-n-${b.bindingId}`,
						principalId: "p_owner123456789012345",
					});
					yield* gw.contacts.claimLinkCode({
						bindingId: b.bindingId,
						userId: uid,
						code: link.code,
						direct: true,
						bot: false,
					});
				}

				const threadId = Schema.decodeSync(ThreadId)(`thr_${encodeUlidAt(clock.nowMs)}`);
				const emittedFrames: { readonly bindingId: string; readonly t: string }[] = [];

				const noReplyMirror = yield* beginChannelMirror({
					ports: {
						runId: "run-nr",
						threadId,
						appOrigin: "https://app.hudson.test",
						send: (bindingId, frame) =>
							Effect.sync(() => {
								emittedFrames.push({ bindingId, t: frame.t });
							}),
					},
					origins: [
						{
							kind: "channel",
							bindingId: slBinding.bindingId,
							conversationId: "slack:D1:",
							platform: "slack",
							profile: channelProfile("slack"),
						},
						{
							kind: "channel",
							bindingId: tgBinding.bindingId,
							conversationId: "telegram:1001",
							platform: "telegram",
							profile: channelProfile("telegram"),
						},
					],
				});

				expect(noReplyMirror.cadenceMsFor(slBinding.bindingId)).toBe(NATIVE_STREAM_CADENCE_MS);
				expect(noReplyMirror.cadenceMsFor(tgBinding.bindingId)).toBe(EDITABLE_STREAM_CADENCE_MS);
				yield* noReplyMirror.text("NO_");
				yield* noReplyMirror.flushNow();
				expect(emittedFrames).toHaveLength(0);
				yield* noReplyMirror.finish({ markdown: "NO_REPLY", entryId: 1 });
				expect(emittedFrames).toHaveLength(0);

				const liveMirror = yield* beginChannelMirror({
					ports: {
						runId: "run-live",
						threadId,
						appOrigin: "https://app.hudson.test",
						send: (bindingId, frame) =>
							gw.streams
								.accept({
									bindingId,
									fromThreadId: threadId,
									frame,
									adapterFor: (id) => gw.adapters.get(id),
								})
								.pipe(
									Effect.asVoid,
									Effect.mapError((e) =>
										e._tag === "ChannelError" ? e : (new Error(e.message) as never),
									),
								),
					},
					origins: [
						{
							kind: "channel",
							bindingId: slBinding.bindingId,
							conversationId: "slack:D1:",
							platform: "slack",
							profile: channelProfile("slack"),
						},
					],
				});

				yield* liveMirror.text("Building release");
				yield* liveMirror.flushNow();
				yield* liveMirror.plan({
					key: "deploy",
					revision: 1,
					phase: "made",
					ownerRequestedProgress: true,
					plan: {
						title: "Deploy plan",
						tasks: [
							{ id: "1", title: "Run tests", status: "in_progress" },
							{ id: "2", title: "Publish", status: "pending" },
						],
					},
				});
				yield* liveMirror.finish({
					markdown: "Release shipped cleanly.",
					entryId: 42,
					suggestedReplies: ["Show logs", "Rollback"],
				});
				expect(slDouble.state.posts.some((p) => p.text.includes("Release shipped cleanly."))).toBe(
					true,
				);
				expect(
					channelPlanMarkdown({ title: "P", tasks: [{ id: "1", title: "A", status: "complete" }] }),
				).toBe("P\n- [x] A");

				yield* gw.notifications.projectPreferences({
					rev: 1,
					prefs: {
						timezone: "UTC",
						quietHours: { start: "22:00", end: "07:00" },
						order: [tgBinding.bindingId, slBinding.bindingId, "push"],
						importantPerHour: 10,
						urgentPerDay: 1,
					},
				});

				const n1 = yield* gw.notifications.recordNotice({
					noticeId: "ntf_1",
					at: clock.nowMs,
					urgency: "important",
					markdown: "Deploy #1 building",
					foldKey: "status_update/deploy",
					fromThreadId: threadId,
				});
				expect(n1.disposition).toBe("held");

				const n2 = yield* gw.notifications.recordNotice({
					noticeId: "ntf_2",
					at: clock.nowMs + 1000,
					urgency: "important",
					markdown: "New customer signup",
					fromThreadId: threadId,
				});
				expect(n2.disposition).toBe("held");

				const n3 = yield* gw.notifications.recordNotice({
					noticeId: "ntf_3",
					at: clock.nowMs + 2000,
					urgency: "important",
					markdown: "Deploy #1 live",
					foldKey: "status_update/deploy",
					fromThreadId: threadId,
				});
				expect(n3.disposition).toBe("held");

				const u1 = yield* gw.notifications.recordNotice({
					noticeId: "ntf_u1",
					at: clock.nowMs + 3000,
					urgency: "urgent",
					markdown: "DB primary failover",
					fromThreadId: threadId,
				});
				expect(u1.effectiveUrgency).toBe("urgent");
				expect(u1.disposition).toBe("logged");

				const u2 = yield* gw.notifications.recordNotice({
					noticeId: "ntf_u2",
					at: clock.nowMs + 4000,
					urgency: "urgent",
					markdown: "Second urgent same local day",
					fromThreadId: threadId,
				});
				expect(u2.effectiveUrgency).toBe("important");
				expect(u2.disposition).toBe("demoted");

				clock.nowMs = Date.UTC(2026, 11, 3, 7, 1, 0);
				const dispatchedSummaries: string[] = [];
				const drainHeld = yield* gw.notifications.drainGroup(n1.groupId ?? "", (req) =>
					Effect.sync(() => {
						if ("bindingId" in req.choice && req.choice.bindingId === tgBinding.bindingId) {
							return { kind: "unavailable" as const };
						}
						dispatchedSummaries.push(req.markdown);
						return { kind: "sent" as const, platformIds: ["sl_summary_1"] };
					}),
				);
				expect(drainHeld.delivered).toBe(true);
				expect(dispatchedSummaries).toHaveLength(1);
				expect(dispatchedSummaries[0]).toBe(
					"3 notices\n\nDeploy #1 live\n\nNew customer signup\n\nSecond urgent same local day",
				);

				const brief1 = yield* gw.notifications.dispatchMorningBriefing(
					{
						occurrenceKey: "schedule:morning:2026-12-03",
						markdown: "Morning briefing: all systems green.",
						fromThreadId: threadId,
						chosenBindingId: slBinding.bindingId,
					},
					() => Effect.succeed({ kind: "sent", platformIds: ["brief_1"] }),
				);
				expect(brief1.replayed).toBe(false);
				const brief2 = yield* gw.notifications.dispatchMorningBriefing(
					{
						occurrenceKey: "schedule:morning:2026-12-03",
						markdown: "Morning briefing: all systems green.",
						fromThreadId: threadId,
						chosenBindingId: slBinding.bindingId,
					},
					() => Effect.succeed({ kind: "sent", platformIds: ["brief_2"] }),
				);
				expect(brief2.replayed).toBe(true);
				expect(brief2.outboundId).toBe(brief1.outboundId);
			}),
		);
	});

	test("9. Listeners (FIFO 1 in-flight, atomic cursor+frame, generation fence), fallback reservations, and Bun SQLite/native staging", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const tempDir = mkdtempSync(join(tmpdir(), "hudson-channels-test-"));

		try {
			await runWithClock(
				clock,
				Effect.gen(function* () {
					const dbPath = join(tempDir, "channels.sqlite");
					const sqliteStorage = yield* acquireSqliteChannelStorage(dbPath);
					const listener = makeChannelListener(sqliteStorage);
					const nativeRuntime = yield* acquireNativeListenerRuntime({
						filesDirectory: join(tempDir, "native-files"),
						listener,
					});

					const idGen1 = {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
						bindingId: "bnd_imsg_local",
						generation: 1,
					};
					yield* listener.bindSession(idGen1);

					yield* listener.enqueueWithCursor({
						identity: idGen1,
						eventId: "ev_1",
						kind: "event",
						payload: { text: "first" },
						nextCursor: "rowid:101",
					});
					yield* listener.enqueueWithCursor({
						identity: idGen1,
						eventId: "ev_2",
						kind: "event",
						payload: { text: "second" },
						nextCursor: "rowid:102",
					});

					expect(yield* listener.currentCursor(idGen1)).toBe("rowid:102");
					const first = yield* listener.nextInFlight(idGen1);
					expect(first?.eventId).toBe("ev_1");
					expect(yield* listener.nextInFlight(idGen1)).toBeNull();

					yield* listener.releaseInFlight({ identity: idGen1, eventId: "ev_wrong" });
					expect(yield* listener.nextInFlight(idGen1)).toBeNull();
					yield* listener.releaseInFlight({
						identity: { ...idGen1, generation: 99 },
						eventId: "ev_1",
					});
					expect(yield* listener.nextInFlight(idGen1)).toBeNull();

					yield* listener.releaseInFlight({ identity: idGen1, eventId: "ev_1" });
					const reacquired = yield* listener.nextInFlight(idGen1);
					expect(reacquired?.eventId).toBe("ev_1");
					expect(yield* listener.nextInFlight(idGen1)).toBeNull();

					yield* listener.acknowledgeFrame({ identity: idGen1, eventId: "ev_1" });
					const second = yield* listener.nextInFlight(idGen1);
					expect(second?.eventId).toBe("ev_2");
					yield* listener.acknowledgeFrame({ identity: idGen1, eventId: "ev_2" });

					const synced = yield* nativeRuntime.syncContacts(idGen1, [
						{
							snapshot: "snap_1",
							part: 0,
							final: true,
							contacts: [{ recipient: "+15551234567", since: clock.nowMs - 86_400_000 }],
						},
					]);
					expect(synced).toBe(1);

					const stagedPath = yield* nativeRuntime.stageTransientFile(
						"out_01J20000000000000000000001",
						"photo.jpg",
						new Uint8Array([1, 2, 3]),
					);
					expect(stagedPath).toContain("photo.jpg");
					yield* nativeRuntime.cleanupOutboundDir("out_01J20000000000000000000001");

					const idGen2 = { ...idGen1, generation: 2 };
					yield* listener.bindSession(idGen2);
					const staleGenExit = yield* Effect.exit(listener.currentCursor(idGen1));
					expect(Exit.isFailure(staleGenExit)).toBe(true);
					yield* listener.enqueueWithCursor({
						identity: idGen2,
						eventId: "ev_gen2",
						kind: "event",
						payload: { text: "gen2" },
					});
					expect((yield* listener.nextInFlight(idGen2))?.eventId).toBe("ev_gen2");
					yield* listener.releaseInFlight({ identity: idGen1, eventId: "ev_gen2" });
					expect(yield* listener.nextInFlight(idGen2)).toBeNull();
					yield* listener.acknowledgeFrame({ identity: idGen2, eventId: "ev_gen2" });

					const ingressKey = randomBytes(32);
					const hpke = yield* generateHpkeKeyPair("p256");
					const gw = yield* makeChannelGateway(sqliteStorage, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					const slBinding = makeBindingRecord("slack");
					const slDouble = makeCarrierTestDouble(slBinding);
					yield* gw.registerBinding(
						{
							bindingId: slBinding.bindingId,
							platform: "slack",
							runtime: "gateway",
							generation: 1,
							credentials: slBinding.credentials,
						},
						() => Effect.succeed(slDouble.adapter),
					);

					const rawOutcome = yield* gw.fallback.acceptRawWebhook({
						bindingId: slBinding.bindingId,
						platform: "slack",
						method: "POST",
						url: "https://hub.hudson.test/webhooks/slack",
						headers: makeSlackSignedPacket({
							bindingId: slBinding.bindingId,
							generation: 1,
							secret: "slack-signing-secret-xyz",
							body: JSON.stringify({
								type: "event_callback",
								event: { type: "message", text: "raw" },
							}),
							timestampSec: Math.floor(clock.nowMs / 1000),
							receivedAt: clock.nowMs,
						}).headers,
						body: toOwnedBytes(
							utf8.encode(
								JSON.stringify({ type: "event_callback", event: { type: "message", text: "raw" } }),
							),
						),
					});
					expect(rawOutcome.kind).toBe("accepted");

					let executions = 0;
					const op = {
						kind: "post" as const,
						bindingId: slBinding.bindingId,
						generation: 1,
						conversation: "slack:D1:",
						cause: "fb-cause-1",
						markdown: "Fallback send",
						files: [],
					};
					const r1 = yield* gw.fallback.reserveAndPerform(op, (o) => {
						executions += 1;
						return slDouble.adapter.perform(o);
					});
					const r2 = yield* gw.fallback.reserveAndPerform(op, (o) => {
						executions += 1;
						return slDouble.adapter.perform(o);
					});
					expect(executions).toBe(1);
					expect(r1).toEqual(r2);
				}),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("10. Property tests: markdown chunk bounds, signed ticket tamper resistance, profile contexts, and classifier cancellation", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const secret = "k".repeat(48);

		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 6000 }),
				fc.integer({ min: 128, max: 2048 }),
				(body, limit) => {
					const parts = channelMarkdown(body, limit);
					for (const part of parts) {
						expect(part.length).toBeLessThanOrEqual(limit);
					}
				},
			),
			{ numRuns: 50 },
		);

		for (const platform of [
			"telegram",
			"slack",
			"discord",
			"whatsapp",
			"imessage",
			"github",
		] as const) {
			const ctx = profileContext(platform, channelProfile(platform));
			expect(ctx).toContain(`Channel: ${platform}.`);
		}

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const signer = yield* makeChannelMediaTicketSigner(
					"acct_abcdefghijklmnopqrstuvwxyz",
					secret,
				);
				const hashSamples = fc.sample(fc.string({ minLength: 1, maxLength: 128 }), 20);
				for (const s of hashSamples) {
					const h = hexEncode(sha256(utf8.encode(s)));
					const url = new URL(
						yield* signer.mint({
							origin: "https://hub.hudson.test",
							hash: h,
							expiresAt: clock.nowMs + 120_000,
						}),
					);
					const ok = yield* signer.verify({ hash: h, query: url.searchParams });
					expect(ok).toBe(`att/acct_abcdefghijklmnopqrstuvwxyz/${h}`);

					const tampered = new URLSearchParams(url.searchParams);
					const origTicket = tampered.get("ticket") ?? "";
					tampered.set("ticket", `${origTicket[0] === "A" ? "B" : "A"}${origTicket.slice(1)}`);
					const bad = yield* signer.verify({ hash: h, query: tampered });
					expect(bad).toBeNull();
				}

				const storage = makeInMemoryChannelStorage();
				const ingressKey = randomBytes(32);
				const hpke = yield* generateHpkeKeyPair("p256");
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
				});
				const tgBinding = makeBindingRecord("telegram");
				const tgDouble = makeCarrierTestDouble(tgBinding);
				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
					},
					() => Effect.succeed(tgDouble.adapter),
				);
				const link = yield* gw.contacts.issueLinkCode({
					bindingId: tgBinding.bindingId,
					requestId: "r-cancel",
					principalId: "p_owner123456789012345",
				});
				yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "owner_cancel",
					code: link.code,
					direct: true,
					bot: false,
				});
				const card = makeApprovalCardSpec();
				const threadId = card.presentation === "interaction" ? card.view.threadId : "";
				const routed = yield* gw.cards.routeCard({
					threadId,
					requestId: "req-cancel",
					frame: { t: "card.owner", card },
					adapterFor: (id) => gw.adapters.get(id),
				});
				const copy = routed.copies[0];
				if (copy?.groupId) {
					yield* gw.cards.flushConfirmationGroup({
						groupId: copy.groupId,
						adapter: tgDouble.adapter,
					});
				}
				const postId = tgDouble.state.posts[0]?.id ?? "";

				const hangingDecide: DecideEffect = () => Effect.never;
				const fiber = yield* Effect.forkChild(
					acceptCardInputEffect({
						storage,
						accountId: gw.accountId,
						ingressKey,
						bindingId: tgBinding.bindingId,
						decide: hangingDecide,
						message: {
							kind: "message",
							platform: "telegram",
							platformMessageId: "tg_cancel_1",
							conversationId: copy?.conversationId ?? "",
							channelId: copy?.conversationId ?? "",
							userId: "owner_cancel",
							bot: false,
							direct: true,
							addressed: true,
							text: "sure thing go ahead",
							replyTo: { platformMessageId: postId, excerpt: "card" },
							attachments: [],
							receivedAt: clock.nowMs,
						},
					}),
				);
				yield* Effect.yieldNow;
				yield* Fiber.interrupt(fiber);
				const exit = yield* Fiber.await(fiber);
				expect(Exit.isFailure(exit)).toBe(true);
			}),
		);
	});

	test("11. P0-1: Concurrency serialization (30 ambient intakes, 10 link claims, 40 chatter vs card CAS) and STRICT 0600 multi-instance SQLite + version 99 refusal", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const tempDir = mkdtempSync(join(tmpdir(), "hudson-channels-p01-"));

		try {
			await runWithClock(
				clock,
				Effect.gen(function* () {
					const memStorage = makeInMemoryChannelStorage();
					const gw = yield* makeChannelGateway(memStorage, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});

					const tgBinding = makeBindingRecord("telegram");
					const slBinding = makeBindingRecord("slack");
					const tgDouble = makeCarrierTestDouble(tgBinding);
					const slDouble = makeCarrierTestDouble(slBinding);
					yield* gw.registerBinding(
						{
							bindingId: tgBinding.bindingId,
							platform: "telegram",
							runtime: "gateway",
							generation: 1,
							credentials: tgBinding.credentials,
						},
						() => Effect.succeed(tgDouble.adapter),
					);
					yield* gw.registerBinding(
						{
							bindingId: slBinding.bindingId,
							platform: "slack",
							runtime: "gateway",
							generation: 1,
							credentials: slBinding.credentials,
						},
						() => Effect.succeed(slDouble.adapter),
					);

					const issuedCodes = yield* Effect.all(
						Array.from({ length: 10 }, (_, idx) =>
							gw.contacts.issueLinkCode({
								bindingId: tgBinding.bindingId,
								requestId: `conc-link-${idx}`,
								principalId: `p_owner_${idx}`,
							}),
						),
						{ concurrency: "unbounded" },
					);
					const claimResults = yield* Effect.all(
						issuedCodes.map((issued, idx) =>
							gw.contacts.claimLinkCode({
								bindingId: tgBinding.bindingId,
								userId: `owner_conc_${idx}`,
								code: issued.code,
								direct: true,
								bot: false,
							}),
						),
						{ concurrency: "unbounded" },
					);
					expect(claimResults.every((r) => r.claimed)).toBe(true);
					const persistedLinkCounts = yield* memStorage.read((state) =>
						Effect.succeed({
							owners: [...state.identities.values()].filter(
								(i) => i.bindingId === tgBinding.bindingId && i.principalKind === "owner",
							).length,
							usedCodes: [...state.linkCodes.values()].filter((c) => c.usedAt !== null).length,
						}),
					);
					expect(persistedLinkCounts.owners).toBe(10);
					expect(persistedLinkCounts.usedCodes).toBe(10);

					yield* gw.delivery.setRoute({
						bindingId: tgBinding.bindingId,
						matchKind: "conversation",
						matchValue: "telegram:group_ambient",
						targetKind: "events_only",
						observeAmbient: true,
					});

					const ambientOutcomes = yield* Effect.all(
						Array.from({ length: 30 }, (_, idx) =>
							gw.delivery.receive(tgBinding.bindingId, {
								kind: "message",
								platform: "telegram",
								platformMessageId: `amb_msg_${idx}`,
								conversationId: "telegram:group_ambient",
								channelId: "telegram:group_ambient",
								userId: "owner_conc_0",
								bot: false,
								direct: false,
								addressed: false,
								text: `Concurrent ambient event #${idx}`,
								attachments: [],
								receivedAt: clock.nowMs + idx,
							}),
						),
						{ concurrency: "unbounded" },
					);
					expect(ambientOutcomes.every((o) => o.kind === "ambient")).toBe(true);
					const ambientPersisted = yield* memStorage.read((state) =>
						Effect.succeed({
							receipts: [...state.intakeReceipts.values()].filter(
								(r) => r.kind === "channel_ambient",
							).length,
							outbox: state.ambientOutbox.size,
						}),
					);
					expect(ambientPersisted.receipts).toBe(30);
					expect(ambientPersisted.outbox).toBe(30);

					const slLink = yield* gw.contacts.issueLinkCode({
						bindingId: slBinding.bindingId,
						requestId: "sl-owner-cas",
						principalId: "p_owner_0",
					});
					yield* gw.contacts.claimLinkCode({
						bindingId: slBinding.bindingId,
						userId: "U_SL_OWNER",
						code: slLink.code,
						direct: true,
						bot: false,
					});
					const cardSpec = makeApprovalCardSpec();
					const threadId = cardSpec.presentation === "interaction" ? cardSpec.view.threadId : "";
					const interactionId = cardSpec.presentation === "interaction" ? cardSpec.view.id : "";
					const callDigest =
						cardSpec.presentation === "interaction" ? (cardSpec.callDigest ?? "") : "";
					const routed = yield* gw.cards.routeCard({
						threadId,
						requestId: "cas-race-card",
						frame: { t: "card.owner", card: cardSpec },
						adapterFor: (id) => gw.adapters.get(id),
					});
					for (const copy of routed.copies) {
						if (copy.groupId) {
							const ad = yield* gw.adapters.get(copy.bindingId);
							if (ad) {
								yield* gw.cards.flushConfirmationGroup({ groupId: copy.groupId, adapter: ad });
							}
						}
					}

					const chatterEffects = Array.from({ length: 40 }, (_, idx) =>
						gw.delivery.receive(tgBinding.bindingId, {
							kind: "message",
							platform: "telegram",
							platformMessageId: `chatter_msg_${idx}`,
							conversationId: "telegram:group_ambient",
							channelId: "telegram:group_ambient",
							userId: `chatter_user_${idx % 5}`,
							bot: false,
							direct: false,
							addressed: false,
							text: `Group chatter #${idx}`,
							attachments: [],
							receivedAt: clock.nowMs + 100 + idx,
						}),
					);
					const casAnswer1 = gw.cards.submitAuthoritativeAnswer(
						{
							threadId,
							interactionId,
							revision: 1,
							answerId: "ans_tg_race",
							actor: "owner",
							via: "telegram",
							callDigest,
							resolution: { kind: "approval", decision: "allow_once" },
						},
						(id) => gw.adapters.get(id),
					);
					const casAnswer2 = gw.cards.submitAuthoritativeAnswer(
						{
							threadId,
							interactionId,
							revision: 1,
							answerId: "ans_sl_race",
							actor: "owner",
							via: "slack",
							callDigest,
							resolution: { kind: "approval", decision: "deny" },
						},
						(id) => gw.adapters.get(id),
					);

					const [cas1, cas2, chatterResults] = yield* Effect.all(
						[casAnswer1, casAnswer2, Effect.all(chatterEffects, { concurrency: "unbounded" })],
						{ concurrency: "unbounded" },
					);
					expect(Number(cas1.won) + Number(cas2.won)).toBe(1);
					expect(cas1.winnerAnswerId).toBe(cas2.winnerAnswerId);
					expect(chatterResults.every((r) => r.kind === "ambient")).toBe(true);
					const postRace = yield* memStorage.read((state) =>
						Effect.succeed({
							ambientTotal: state.ambientOutbox.size,
							interaction: state.interactions.get(`${threadId}\u001f${interactionId}`),
						}),
					);
					expect(postRace.ambientTotal).toBe(70);
					expect(postRace.interaction?.status).toBe("resolved");
					expect(postRace.interaction?.winnerAnswerId).toBe(cas1.winnerAnswerId);

					const nestedDir = join(tempDir, "private-sub");
					const dbPath = join(nestedDir, "channels.sqlite");
					const s1 = yield* acquireSqliteChannelStorage(dbPath);
					const s2 = yield* acquireSqliteChannelStorage(dbPath);

					expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
					expect(statSync(dbPath).mode & 0o777).toBe(0o600);

					const inspectDb = new Database(dbPath, { readonly: true });
					try {
						const tables = inspectDb
							.query<{ name: string; sql: string }, []>(
								"SELECT name, sql FROM sqlite_master WHERE type = 'table'",
							)
							.all();
						expect(tables.some((t) => t.name === "channel_state_snapshot")).toBe(false);
						expect(tables.some((t) => t.name === "channel_meta" && t.sql.includes("STRICT"))).toBe(
							true,
						);
						expect(
							tables.some((t) => t.name === "channel_outbox_ledger" && t.sql.includes("STRICT")),
						).toBe(true);
						expect(
							tables.some((t) => t.name === "channel_intake_receipts" && t.sql.includes("STRICT")),
						).toBe(true);
						const jm = inspectDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
						expect(jm?.journal_mode.toLowerCase()).toBe("wal");
						const ver = inspectDb
							.query<{ value: string }, []>(
								"SELECT value FROM channel_meta WHERE key = 'schema_version'",
							)
							.get();
						expect(ver?.value).toBe("2");
					} finally {
						inspectDb.close();
					}

					yield* Effect.all(
						[
							s1.transact((state) =>
								Effect.sync(() => {
									state.hosts.set("host_from_s1", {
										hostId: "host_from_s1",
										connected: true,
										updatedAt: clock.nowMs,
									});
								}),
							),
							s2.transact((state) =>
								Effect.sync(() => {
									state.hosts.set("host_from_s2", {
										hostId: "host_from_s2",
										connected: true,
										updatedAt: clock.nowMs + 1,
									});
								}),
							),
						],
						{ concurrency: "unbounded" },
					);

					const seenByS1 = yield* s1.read((st) => Effect.succeed([...st.hosts.keys()].sort()));
					const seenByS2 = yield* s2.read((st) => Effect.succeed([...st.hosts.keys()].sort()));
					expect(seenByS1).toEqual(["host_from_s1", "host_from_s2"]);
					expect(seenByS2).toEqual(["host_from_s1", "host_from_s2"]);

					const legacyDb = new Database(dbPath);
					try {
						legacyDb.transaction(() =>
							legacyDb.exec(
								"ALTER TABLE channel_cards DROP COLUMN home_scope; UPDATE channel_meta SET value='1' WHERE key='schema_version'; PRAGMA user_version=1",
							),
						)();
					} finally {
						legacyDb.close();
					}
					const s3 = yield* acquireSqliteChannelStorage(dbPath);
					const seenByS3 = yield* s3.read((st) => Effect.succeed([...st.hosts.keys()].sort()));
					expect(seenByS3).toEqual(["host_from_s1", "host_from_s2"]);

					const futureDb = new Database(dbPath);
					try {
						futureDb.exec("UPDATE channel_meta SET value = '99' WHERE key = 'schema_version'");
					} finally {
						futureDb.close();
					}
					const futureExit = yield* Effect.exit(acquireSqliteChannelStorage(dbPath));
					expect(Exit.isFailure(futureExit)).toBe(true);

					const verifyUntouched = new Database(dbPath, { readonly: true });
					try {
						const hostCount = verifyUntouched
							.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM channel_hosts")
							.get();
						expect(hostCount?.cnt).toBe(2);
					} finally {
						verifyUntouched.close();
					}
				}),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("12. P0-2: Real production HTTP/REST carrier adapters across all 6 carriers and Telegram/WhatsApp media resolvers", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const requests: {
			readonly method: string;
			readonly url: string;
			readonly auth: string | null;
		}[] = [];

		const mockFetch = async (
			input: string | URL | Request,
			init?: RequestInit,
		): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			requests.push({ method, url, auth: headers.get("authorization") });

			if (url.includes("/bot") && url.endsWith("/sendMessage")) {
				return Response.json({ ok: true, result: { message_id: 701 } });
			}
			if (url.includes("/bot") && url.endsWith("/editMessageText")) {
				return Response.json({ ok: true, result: { message_id: 701 } });
			}
			if (url.includes("/bot") && (url.endsWith("/sendPhoto") || url.endsWith("/sendDocument"))) {
				return Response.json({ ok: true, result: { message_id: 702 } });
			}
			if (url.includes("/bot") && url.endsWith("/answerCallbackQuery")) {
				return Response.json({ ok: true, result: true });
			}
			if (url.includes("/bot") && url.includes("/getFile?")) {
				return Response.json({ ok: true, result: { file_path: "photos/file_42.jpg" } });
			}
			if (url.includes("/bot") && url.endsWith("/getUpdates")) {
				return Response.json({
					ok: true,
					result: [
						{
							update_id: 500,
							message: {
								message_id: 99,
								from: { id: 1001, first_name: "Chris", is_bot: false },
								chat: { id: 1001, type: "private" },
								text: "polled hi",
							},
						},
					],
				});
			}
			if (url.endsWith("/chat.postMessage")) {
				return Response.json({ ok: true, ts: "1700000001.000100" });
			}
			if (url.endsWith("/chat.update")) {
				return Response.json({ ok: true, ts: "1700000001.000100" });
			}
			if (url.endsWith("/conversations.open")) {
				return Response.json({ ok: true, channel: { id: "D9988" } });
			}
			if (url.includes("/conversations.history")) {
				return Response.json({
					ok: true,
					messages: [{ ts: "1700000001.000100", user: "UBOT1", text: "Hello Slack" }],
				});
			}
			if (url.endsWith("/chat.startStream")) {
				return Response.json({ ok: true, ts: "1700000002.000200" });
			}
			if (url.endsWith("/chat.appendStream") || url.endsWith("/chat.stopStream")) {
				return Response.json({ ok: true, ts: "1700000002.000200" });
			}
			if (url.endsWith("/files.getUploadURLExternal")) {
				return Response.json({
					ok: true,
					upload_url: "https://files.slack.com/upload/v1/abc",
					file_id: "F12345",
				});
			}
			if (url === "https://files.slack.com/upload/v1/abc") {
				return new Response("OK", { status: 200 });
			}
			if (url.endsWith("/files.completeUploadExternal")) {
				return Response.json({ ok: true, files: [{ id: "F12345" }] });
			}
			if (url.endsWith("/users/@me/channels")) {
				return Response.json({ id: "888777666" });
			}
			if (url.includes("/channels/888777666/messages") && method === "POST") {
				return Response.json({ id: "111222333444" });
			}
			if (url.includes("/channels/888777666/messages/111222333444") && method === "PATCH") {
				return Response.json({ id: "111222333444" });
			}
			if (url.includes("/channels/888777666/messages") && method === "GET") {
				return Response.json([
					{
						id: "111222333444",
						content: "Hello Discord",
						timestamp: new Date(clock.nowMs).toISOString(),
						author: { id: "999999999999999999", username: "Hudson", bot: true },
					},
				]);
			}
			if (url.includes("/100020003000/messages") && method === "POST") {
				return Response.json({ messages: [{ id: "wamid.out.1" }] });
			}
			if (url.endsWith("/media_wa_999") && method === "GET") {
				return Response.json({
					url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=999",
				});
			}
			if (url.includes("/chats/chat_linq_1/messages") && method === "POST") {
				return Response.json({ id: "linq_msg_1" });
			}
			if (url.includes("/chats/chat_linq_1/messages") && method === "GET") {
				return Response.json({
					messages: [
						{ id: "linq_msg_1", sender: "me", text: "Hi Linq", at: clock.nowMs, isFromMe: true },
					],
				});
			}
			if (url.includes("/repos/acme/web/issues/12/comments") && method === "POST") {
				return Response.json({ id: 55501 });
			}
			if (url.includes("/repos/acme/web/issues/comments/55501") && method === "PATCH") {
				return Response.json({ id: 55501 });
			}
			if (url.includes("/repos/acme/web/issues/12/comments") && method === "GET") {
				return Response.json([
					{
						id: 55501,
						body: "GitHub comment body",
						created_at: new Date(clock.nowMs).toISOString(),
						user: { login: "hudson-bot", type: "Bot" },
					},
				]);
			}
			return new Response("Not Found", { status: 404 });
		};

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const tgBinding = makeBindingRecord("telegram", { runtime: "local" });
				const tg = makeChannelAdapter(tgBinding, {
					fetch: mockFetch,
					ownerAllowList: () => new Set(["1001"]),
				});
				const tgSend = yield* tg.perform({
					kind: "post",
					bindingId: tgBinding.bindingId,
					generation: 1,
					conversation: "telegram:1001",
					cause: "tg-1",
					markdown: "Hello Telegram",
					files: [
						{
							filename: "pic.jpg",
							mimeType: "image/jpeg",
							sha256: "0".repeat(64),
							bytes: 3,
							data: new Uint8Array([0xff, 0xd8, 0xff]),
						},
					],
				});
				expect(tgSend).toEqual({ kind: "sent", ids: ["702", "701"] });
				yield* tg.perform({
					kind: "edit",
					bindingId: tgBinding.bindingId,
					generation: 1,
					conversation: "telegram:1001",
					cause: "tg-edit",
					id: "701",
					markdown: "Edited Telegram",
					stripButtons: true,
				});
				yield* answerTelegramCallbackQuery({
					botToken: tgBinding.credentials.botToken ?? "",
					callbackQueryId: "cbq_1",
					text: "Done",
					fetch: mockFetch,
				});
				const polled = yield* pollTelegramUpdates({
					binding: tgBinding,
					offset: 1,
					fetch: mockFetch,
				});
				expect(polled.packets).toHaveLength(1);
				expect(polled.nextOffset).toBe(501);
				const polledAccepted = yield* tg.receive(polled.packets[0] as CarrierPacket);
				expect(polledAccepted.kind).toBe("messages");
				const tgMedia = yield* resolveTelegramMediaUrl({
					botToken: tgBinding.credentials.botToken ?? "",
					fileId: "file_42",
					fetch: mockFetch,
				});
				expect(tgMedia.url).toBe(
					`https://api.telegram.org/file/bot${tgBinding.credentials.botToken}/photos/file_42.jpg`,
				);

				const slBinding = makeBindingRecord("slack");
				const sl = makeChannelAdapter(slBinding, { fetch: mockFetch });
				expect(
					yield* sl.perform({
						kind: "openDM",
						bindingId: slBinding.bindingId,
						generation: 1,
						userId: "U1",
					}),
				).toEqual({ kind: "room", room: "slack:D9988:" });
				const slStreamOpen = yield* sl.perform({
					kind: "open",
					bindingId: slBinding.bindingId,
					generation: 1,
					conversation: "slack:D9988:",
					cause: "sl-stream",
					placeholder: "Working...",
				});
				expect(slStreamOpen).toEqual({ kind: "sent", ids: ["1700000002.000200"] });
				yield* sl.perform({
					kind: "delta",
					bindingId: slBinding.bindingId,
					generation: 1,
					conversation: "slack:D9988:",
					cause: "sl-stream",
					id: "1700000002.000200",
					body: { text: "Step 1", delta: "Step 1" },
				});
				yield* sl.perform({
					kind: "close",
					bindingId: slBinding.bindingId,
					generation: 1,
					conversation: "slack:D9988:",
					cause: "sl-stream",
					id: "1700000002.000200",
					body: { text: "Complete" },
				});
				const slFilePost = yield* sl.perform({
					kind: "post",
					bindingId: slBinding.bindingId,
					generation: 1,
					conversation: "slack:D9988:",
					cause: "sl-file",
					markdown: "Attached log",
					files: [
						{
							filename: "build.log",
							mimeType: "text/plain",
							sha256: "1".repeat(64),
							bytes: 4,
							data: new Uint8Array([1, 2, 3, 4]),
						},
					],
				});
				expect(slFilePost).toEqual({ kind: "sent", ids: ["F12345"] });
				const slHist = yield* sl.perform({
					kind: "history",
					bindingId: slBinding.bindingId,
					generation: 1,
					conversation: "slack:D9988:",
					options: { direction: "backward", limit: 10 },
					scope: "conversation",
				});
				expect(slHist.kind).toBe("history");
				if (slHist.kind === "history") expect(slHist.messages).toHaveLength(1);

				const dcBinding = makeBindingRecord("discord");
				const dc = makeChannelAdapter(dcBinding, { fetch: mockFetch });
				expect(
					yield* dc.perform({
						kind: "openDM",
						bindingId: dcBinding.bindingId,
						generation: 1,
						userId: "555",
					}),
				).toEqual({ kind: "room", room: "discord:@me:888777666" });
				const dcPost = yield* dc.perform({
					kind: "post",
					bindingId: dcBinding.bindingId,
					generation: 1,
					conversation: "discord:@me:888777666",
					cause: "dc-1",
					markdown: "Hello Discord",
					files: [],
				});
				expect(dcPost).toEqual({ kind: "sent", ids: ["111222333444"] });
				yield* dc.perform({
					kind: "edit",
					bindingId: dcBinding.bindingId,
					generation: 1,
					conversation: "discord:@me:888777666",
					cause: "dc-edit",
					id: "111222333444",
					markdown: "Edited Discord",
					stripButtons: true,
				});
				const dcRec = yield* dc.reconcile({
					bindingId: dcBinding.bindingId,
					generation: 1,
					conversation: "discord:@me:888777666",
					cause: "dc-1",
					expectedText: "Hello Discord",
					sinceMs: clock.nowMs - 1000,
				});
				expect(dcRec).toEqual({ kind: "confirmed_sent", ids: ["111222333444"] });

				const waBinding = makeBindingRecord("whatsapp");
				const wa = makeChannelAdapter(waBinding, { fetch: mockFetch });
				const waText = yield* wa.perform({
					kind: "post",
					bindingId: waBinding.bindingId,
					generation: 1,
					conversation: "whatsapp:100020003000:15551234",
					cause: "wa-1",
					markdown: "Choose",
					files: [],
					buttons: [{ id: "b1", label: "Allow", value: "i:ABCDE:0:1" }],
				});
				expect(waText).toEqual({ kind: "sent", ids: ["wamid.out.1"] });
				const waTpl = yield* wa.perform({
					kind: "template",
					bindingId: waBinding.bindingId,
					generation: 1,
					conversation: "whatsapp:100020003000:15551234",
					cause: "wa-tpl",
					outboundId: "out_1",
					name: "hudson_update",
					language: "en_US",
					markdown: "Ping",
				});
				expect(waTpl).toEqual({ kind: "sent", ids: ["wamid.out.1"] });
				const waMedia = yield* resolveWhatsAppMediaUrl({
					accessToken: waBinding.credentials.accessToken ?? "",
					mediaId: "media_wa_999",
					fetch: mockFetch,
				});
				expect(waMedia.url).toBe(
					"https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=999",
				);
				expect(waMedia.headers?.authorization).toBe(`Bearer ${waBinding.credentials.accessToken}`);

				const imLinqBinding = makeBindingRecord("imessage", { runtime: "gateway" });
				const imLinq = makeChannelAdapter(imLinqBinding, { fetch: mockFetch });
				expect(
					yield* imLinq.perform({
						kind: "post",
						bindingId: imLinqBinding.bindingId,
						generation: 1,
						conversation: "imessage:chat_linq_1",
						cause: "im-1",
						markdown: "Hi Linq",
						files: [],
					}),
				).toEqual({ kind: "sent", ids: ["linq_msg_1"] });
				const imLinqHist = yield* imLinq.perform({
					kind: "history",
					bindingId: imLinqBinding.bindingId,
					generation: 1,
					conversation: "imessage:chat_linq_1",
					options: { direction: "backward", limit: 5 },
					scope: "conversation",
				});
				expect(imLinqHist.kind).toBe("history");

				const localMacSent: string[] = [];
				const imMacBinding = makeBindingRecord("imessage", { runtime: "listener" });
				const imMac = makeChannelAdapter(imMacBinding, {
					localMacTransport: {
						send: ({ text }) =>
							Effect.sync(() => {
								localMacSent.push(text);
								return ["mac_guid_1"];
							}),
					},
				});
				expect(
					yield* imMac.perform({
						kind: "post",
						bindingId: imMacBinding.bindingId,
						generation: 1,
						conversation: "imessage:iMessage;-;+1555",
						cause: "mac-1",
						markdown: "Hello from Mac",
						files: [],
					}),
				).toEqual({ kind: "sent", ids: ["mac_guid_1"] });
				expect(localMacSent).toEqual(["Hello from Mac"]);

				const ghBinding = makeBindingRecord("github", {
					credentials: {
						...makeBindingRecord("github").credentials,
						installationToken: "ghs_test_install_token_12",
					},
				});
				const gh = makeChannelAdapter(ghBinding, { fetch: mockFetch });
				expect(
					yield* gh.perform({
						kind: "post",
						bindingId: ghBinding.bindingId,
						generation: 1,
						conversation: "github:acme/web#12",
						cause: "gh-1",
						markdown: "GitHub comment body",
						files: [],
					}),
				).toEqual({ kind: "sent", ids: ["55501"] });
				expect(
					yield* gh.perform({
						kind: "edit",
						bindingId: ghBinding.bindingId,
						generation: 1,
						conversation: "github:acme/web#12",
						cause: "gh-edit",
						id: "55501",
						markdown: "Edited GitHub comment",
					}),
				).toEqual({ kind: "sent", ids: ["55501"] });
				const ghHist = yield* gh.perform({
					kind: "history",
					bindingId: ghBinding.bindingId,
					generation: 1,
					conversation: "github:acme/web#12",
					options: { direction: "forward", limit: 10 },
					scope: "conversation",
				});
				expect(ghHist.kind).toBe("history");

				const waSeenAuth: (string | null)[] = [];
				const media = yield* makeChannelMedia({
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ticketSecret: "s".repeat(48),
					objects: makeInMemoryMediaObjectStore(),
					inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
					resolveMediaLocator: makeCarrierMediaLocatorResolver({ fetch: mockFetch }),
					transport: {
						resolve: () => Effect.succeed([{ address: "93.184.216.34", family: 4 }]),
						fetch: ({ url, headers }) =>
							Effect.sync(() => {
								if (url.hostname === "lookaside.fbsbx.com") {
									waSeenAuth.push(headers.get("authorization"));
									return new Response(
										new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]),
										{
											status: 200,
										},
									);
								}
								return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]), {
									status: 200,
								});
							}),
					},
				});

				const stagedTg = yield* media.stageInbound({
					bindingPlatform: "telegram",
					credentials: tgBinding.credentials,
					attachments: [{ kind: "image", fetchMetadata: { fileId: "file_42" } }],
				});
				expect(stagedTg).toHaveLength(1);
				expect(stagedTg[0]?.mimeType).toBe("image/jpeg");

				const stagedWa = yield* media.stageInbound({
					bindingPlatform: "whatsapp",
					credentials: waBinding.credentials,
					attachments: [{ kind: "image", fetchMetadata: { mediaId: "media_wa_999" } }],
				});
				expect(stagedWa).toHaveLength(1);
				expect(stagedWa[0]?.mimeType).toBe("image/png");
				expect(waSeenAuth).toEqual([`Bearer ${waBinding.credentials.accessToken}`]);
				expect(requests.some((r) => r.url.includes("/chat.startStream"))).toBe(true);
				expect(requests.some((r) => r.url.includes("/chat.appendStream"))).toBe(true);
				expect(requests.some((r) => r.url.includes("/chat.stopStream"))).toBe(true);
				expect(requests.some((r) => r.url.includes("/files.getUploadURLExternal"))).toBe(true);
				expect(
					requests.some((r) => r.url.includes("/issues/comments/55501") && r.method === "PATCH"),
				).toBe(true);
			}),
		);
	});

	test("13. P1-1..P1-6: Outbox lease, rejected terminal, consumed link code refusal, runtime transport auth, epoch-1 media, Telegram stranger drop", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpkeEpoch0 = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const hpkeEpoch1 = await Effect.runPromise(generateHpkeKeyPair("p256"));

		await runWithClock(
			clock,
			Effect.gen(function* () {
				const storage = makeInMemoryChannelStorage();
				const abandonedIds: string[] = [];
				const gw = yield* makeChannelGateway(storage, {
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ingressKey,
					inboundPublicKey: () => Effect.succeed({ key: hpkeEpoch1.publicKey, epoch: 1 }),
					hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
					managerNamed: () => Effect.succeed(null),
					onOutboxAbandoned: (notice) =>
						Effect.sync(() => {
							abandonedIds.push(notice.outboundId);
						}),
				});

				const slBinding = makeBindingRecord("slack");
				const slDouble = makeCarrierTestDouble(slBinding);
				yield* gw.registerBinding(
					{
						bindingId: slBinding.bindingId,
						platform: "slack",
						runtime: "gateway",
						generation: 1,
						credentials: slBinding.credentials,
					},
					() => Effect.succeed(slDouble.adapter),
				);

				const gate = yield* Deferred.make<void>();
				let performCalls = 0;
				const startedGate = yield* Deferred.make<void>();
				const slowAdapter = {
					...slDouble.adapter,
					perform: (op: Parameters<typeof slDouble.adapter.perform>[0]) =>
						Effect.gen(function* () {
							performCalls += 1;
							yield* Deferred.succeed(startedGate, undefined);
							yield* Deferred.await(gate);
							return yield* slDouble.adapter.perform(op);
						}),
				};

				const leaseOutId = `out_${encodeUlidAt(clock.nowMs + 10)}`;
				yield* gw.outbox.post({
					outboundId: leaseOutId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Lease protected",
				});
				const firstFiber = yield* Effect.forkChild(
					gw.outbox.run(leaseOutId, () => Effect.succeed(slowAdapter)),
				);
				yield* Deferred.await(startedGate);
				const concurrentRun = yield* gw.outbox.run(leaseOutId, () => Effect.succeed(slowAdapter));
				expect(concurrentRun.state).toBe("sending");
				expect(concurrentRun.inFlight).toBe(true);
				expect(performCalls).toBe(1);

				yield* Deferred.succeed(gate, undefined);
				const firstOutcome = yield* Fiber.join(firstFiber);
				expect(firstOutcome.state).toBe("sent");
				expect(performCalls).toBe(1);
				expect(slDouble.state.posts.filter((p) => p.cause === leaseOutId)).toHaveLength(1);

				const crashOutId = `out_${encodeUlidAt(clock.nowMs + 11)}`;
				yield* gw.outbox.post({
					outboundId: crashOutId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Crashed mid-send",
				});
				const crashStarted = yield* Deferred.make<void>();
				const hangGate = yield* Deferred.make<void>();
				const crashFiber = yield* Effect.forkChild(
					gw.outbox.run(crashOutId, () =>
						Effect.succeed({
							...slDouble.adapter,
							perform: () =>
								Deferred.succeed(crashStarted, undefined).pipe(
									Effect.andThen(Deferred.await(hangGate)),
									Effect.as({ kind: "sent" as const, ids: ["never"] }),
								),
						}),
					),
				);
				yield* Deferred.await(crashStarted);
				yield* Fiber.interrupt(crashFiber);
				const beforeExpiry = yield* gw.outbox.run(crashOutId, () =>
					Effect.succeed(slDouble.adapter),
				);
				expect(beforeExpiry.inFlight).toBe(true);
				clock.advance(OUTBOX_SENDING_LEASE_MS + 1);
				const afterExpiry = yield* gw.outbox.run(crashOutId, () =>
					Effect.succeed(slDouble.adapter),
				);
				expect(afterExpiry.state).toBe("sent");

				const rejOutId = `out_${encodeUlidAt(clock.nowMs + 12)}`;
				yield* gw.outbox.post({
					outboundId: rejOutId,
					bindingId: slBinding.bindingId,
					conversationId: "slack:D1:",
					markdown: "Permanent 4xx rejection",
				});
				slDouble.state.setMode({ kind: "rejected", reason: "400 channel_not_found" });
				const rejOutcome = yield* gw.outbox.run(rejOutId, () => Effect.succeed(slDouble.adapter));
				expect(rejOutcome.state).toBe("abandoned");
				expect(rejOutcome.rejected).toBe(true);
				expect(abandonedIds).toContain(rejOutId);
				const rejLedger = yield* gw.outbox.getLedger(rejOutId);
				expect(rejLedger?.state).toBe("abandoned");
				expect(rejLedger?.nextAttemptAt).toBeNull();
				slDouble.state.setMode({ kind: "online" });

				const tgBinding = makeBindingRecord("telegram", { runtime: "gateway" });
				const tgOwners = new Set(["1001"]);
				const tgDouble = makeCarrierTestDouble(tgBinding, {
					ownerAllowList: () => tgOwners,
				});
				yield* gw.registerBinding(
					{
						bindingId: tgBinding.bindingId,
						platform: "telegram",
						runtime: "gateway",
						generation: 1,
						credentials: tgBinding.credentials,
					},
					() => Effect.succeed(tgDouble.adapter),
				);

				const code1 = yield* gw.contacts.issueLinkCode({
					bindingId: tgBinding.bindingId,
					requestId: "req-single-use",
					principalId: "p_owner123456789012345",
				});
				clock.advance(5_000);
				const code1Repeat = yield* gw.contacts.issueLinkCode({
					bindingId: tgBinding.bindingId,
					requestId: "req-single-use",
					principalId: "p_owner123456789012345",
				});
				expect(code1Repeat.code).toBe(code1.code);
				expect(code1Repeat.expiresAt).toBe(code1.expiresAt);

				const claimed = yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "1001",
					code: code1.code,
					direct: true,
					bot: false,
				});
				expect(claimed.claimed).toBe(true);

				const reissueUsed = yield* Effect.result(
					gw.contacts.issueLinkCode({
						bindingId: tgBinding.bindingId,
						requestId: "req-single-use",
						principalId: "p_owner123456789012345",
					}),
				);
				expect(reissueUsed._tag).toBe("Failure");
				if (reissueUsed._tag === "Failure") {
					expect(reissueUsed.failure.code).toBe("link_code_already_used");
				}
				const attackerClaim = yield* gw.contacts.claimLinkCode({
					bindingId: tgBinding.bindingId,
					userId: "attacker_after_reissue",
					code: code1.code,
					direct: true,
					bot: false,
				});
				expect(attackerClaim.claimed).toBe(false);

				const spoofedPolling = yield* Effect.result(
					gw.receivePacket({
						bindingId: tgBinding.bindingId,
						generation: 1,
						method: "POST",
						url: "https://hub.hudson.test/webhooks/telegram",
						headers: {},
						body: toOwnedBytes(
							utf8.encode(
								JSON.stringify({
									update_id: 99,
									message: {
										message_id: 1,
										from: { id: 1001, is_bot: false },
										chat: { id: 1001, type: "private" },
										text: "spoofed polling on webhook binding",
									},
								}),
							),
						),
						receivedAt: clock.nowMs,
						transport: "polling",
					}),
				);
				expect(spoofedPolling._tag).toBe("Failure");
				if (spoofedPolling._tag === "Failure") {
					expect(spoofedPolling.failure.code).toBe("invalid_signature");
				}

				const slackNoSecretBinding = makeBindingRecord("slack", {
					bindingId: "bnd_slack_local_nosecret",
					runtime: "local",
					credentials: { botToken: "xoxb-only" },
				});
				const slackNoSecretDouble = makeCarrierTestDouble(slackNoSecretBinding);
				const slackFailClosed = yield* Effect.result(
					slackNoSecretDouble.adapter.receive({
						bindingId: slackNoSecretBinding.bindingId,
						generation: 1,
						method: "EVENT",
						url: "https://hub.hudson.test/socket/slack",
						headers: {},
						body: toOwnedBytes(
							utf8.encode(JSON.stringify({ event: { type: "message", text: "hi" } })),
						),
						receivedAt: clock.nowMs,
						transport: "socket",
					}),
				);
				expect(slackFailClosed._tag).toBe("Failure");
				if (slackFailClosed._tag === "Failure") {
					expect(slackFailClosed.failure.code).toBe("invalid_signature");
				}

				const resolvedEpochs: number[] = [];
				const media = yield* makeChannelMedia({
					accountId: "acct_abcdefghijklmnopqrstuvwxyz",
					ticketSecret: "t".repeat(48),
					objects: makeInMemoryMediaObjectStore(),
					inboundPublicKey: () => Effect.succeed({ key: hpkeEpoch1.publicKey, epoch: 1 }),
					transport: {
						resolve: () => Effect.succeed([{ address: "93.184.216.34", family: 4 }]),
						fetch: () => Effect.succeed(new Response(new Uint8Array([1, 2, 3]), { status: 200 })),
					},
				});
				const stagedEpoch1 = yield* media.stageInbound({
					bindingPlatform: "telegram",
					credentials: tgBinding.credentials,
					attachments: [
						{
							kind: "image",
							data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8]),
						},
					],
				});
				const openedEpoch1 = yield* media.openStaged({
					ref: stagedEpoch1[0] as NonNullable<(typeof stagedEpoch1)[0]>,
					resolveInboundKey: (epoch) =>
						Effect.sync(() => {
							resolvedEpochs.push(epoch);
							return epoch === 1 ? hpkeEpoch1.privateKey : hpkeEpoch0.privateKey;
						}),
				});
				expect(resolvedEpochs).toEqual([1]);
				expect(openedEpoch1.byteLength).toBe(10);

				const strangerCb = yield* gw.receivePacket({
					bindingId: tgBinding.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/telegram",
					headers: { "x-telegram-bot-api-secret-token": "tg-secret-token-123" },
					body: toOwnedBytes(
						utf8.encode(
							JSON.stringify({
								update_id: 101,
								callback_query: {
									id: "cb_stranger_1",
									from: { id: 9999, first_name: "Mallory", is_bot: false },
									message: { message_id: 55, chat: { id: 9999, type: "private" } },
									data: "i:ABCDE:0:1",
								},
							}),
						),
					),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(strangerCb.acceptance.kind).toBe("ignored");
				expect(strangerCb.cardOutcomes).toEqual([]);
				expect(strangerCb.intakeOutcomes).toEqual([]);

				const strangerEdit = yield* tgDouble.adapter.receive({
					bindingId: tgBinding.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/telegram",
					headers: { "x-telegram-bot-api-secret-token": "tg-secret-token-123" },
					body: toOwnedBytes(
						utf8.encode(
							JSON.stringify({
								update_id: 102,
								edited_message: {
									message_id: 56,
									from: { id: 9999, first_name: "Mallory", is_bot: false },
									chat: { id: 9999, type: "private" },
									text: "edited text",
								},
							}),
						),
					),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(strangerEdit.kind).toBe("ignored");

				const tgNoAllowDouble = makeCarrierTestDouble(tgBinding);
				const noAllowMedia = yield* tgNoAllowDouble.adapter.receive({
					bindingId: tgBinding.bindingId,
					generation: 1,
					method: "POST",
					url: "https://hub.hudson.test/webhooks/telegram",
					headers: { "x-telegram-bot-api-secret-token": "tg-secret-token-123" },
					body: toOwnedBytes(
						utf8.encode(
							JSON.stringify({
								update_id: 103,
								message: {
									message_id: 57,
									from: { id: 1001, first_name: "Chris", is_bot: false },
									chat: { id: 1001, type: "private" },
									text: "photo without allowlist",
									photo: [{ file_id: "should_be_stripped", file_size: 512 }],
								},
							}),
						),
					),
					receivedAt: clock.nowMs,
					transport: "webhook",
				});
				expect(noAllowMedia.kind).toBe("messages");
				if (noAllowMedia.kind === "messages") {
					expect(noAllowMedia.messages[0]?.attachments).toEqual([]);
				}
			}),
		);
	});

	test("14. P2-9..P2-15: GitHub install fence, generation recheck, durable intake replies & ChannelHome receipts, fault-tolerant card resolution retry, 6to4/Teredo SSRF, atomic WA usage", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const tempDir = mkdtempSync(join(tmpdir(), "hudson-channels-p2-"));

		try {
			await runWithClock(
				clock,
				Effect.gen(function* () {
					expect(isPublicUnicastAddress("2002:0a00:0001::1", 6)).toBe(false);
					expect(isPublicUnicastAddress("2002:7f00:0001::1", 6)).toBe(false);
					expect(isPublicUnicastAddress("2001:0000:4136:e378:8000:63bf:3fff:fdd2", 6)).toBe(false);
					expect(isPublicUnicastAddress("2001:0::1", 6)).toBe(false);
					expect(isPublicUnicastAddress("2606:2800:220:1:248:1893:25c8:1946", 6)).toBe(true);

					const ghBinding = makeBindingRecord("github");
					const ghDouble = makeCarrierTestDouble(ghBinding);
					const ghMissingInstallBody = JSON.stringify({
						repository: { full_name: "acme/web" },
						issue: { number: 42 },
						comment: { id: 100, body: "@hudson-bot hi" },
						sender: { login: "chris", type: "User" },
					});
					const ghSig = `sha256=${hexEncode(hmacSha256(utf8.encode("gh-webhook-secret"), utf8.encode(ghMissingInstallBody)))}`;
					const ghMissingRes = yield* Effect.result(
						ghDouble.adapter.receive({
							bindingId: ghBinding.bindingId,
							generation: 1,
							method: "POST",
							url: "https://hub.hudson.test/webhooks/github",
							headers: {
								"x-github-event": "issue_comment",
								"x-github-delivery": "deliv-missing-inst",
								"x-hub-signature-256": ghSig,
							},
							body: toOwnedBytes(utf8.encode(ghMissingInstallBody)),
							receivedAt: clock.nowMs,
							transport: "webhook",
						}),
					);
					expect(ghMissingRes._tag).toBe("Failure");
					if (ghMissingRes._tag === "Failure") {
						expect(ghMissingRes.failure.code).toBe("rejected");
					}

					const dbPath = join(tempDir, "p2-durable.sqlite");
					const sqlite1 = yield* acquireSqliteChannelStorage(dbPath);
					let bumpGenDuringCopy = false;
					const gw1 = yield* makeChannelGateway(sqlite1, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: (name) =>
							Effect.succeed(name.toLowerCase() === "shop" ? "proj_shop_1" : null),
						copyAttachments: (bindingId) =>
							Effect.gen(function* () {
								if (bumpGenDuringCopy) {
									yield* sqlite1.transact((st) =>
										Effect.sync(() => {
											const b = st.bindings.get(bindingId);
											if (b) st.bindings.set(bindingId, { ...b, generation: b.generation + 1 });
										}),
									);
								}
								return [];
							}),
					});

					const tgBinding = makeBindingRecord("telegram");
					const slBinding = makeBindingRecord("slack");
					const waBinding = makeBindingRecord("whatsapp");
					const tgDouble = makeCarrierTestDouble(tgBinding);
					const slDouble = makeCarrierTestDouble(slBinding);
					const waDouble = makeCarrierTestDouble(waBinding);

					for (const [b, d] of [
						[tgBinding, tgDouble],
						[slBinding, slDouble],
						[waBinding, waDouble],
					] as const) {
						yield* gw1.registerBinding(
							{
								bindingId: b.bindingId,
								platform: b.platform,
								runtime: "gateway",
								generation: 1,
								credentials: b.credentials,
							},
							() => Effect.succeed(d.adapter),
						);
					}

					const tgLink = yield* gw1.contacts.issueLinkCode({
						bindingId: tgBinding.bindingId,
						requestId: "p2-tg-link",
						principalId: "p_owner123456789012345",
					});
					const linkReply = yield* gw1.delivery.receive(tgBinding.bindingId, {
						kind: "message",
						platform: "telegram",
						platformMessageId: "m_link_durable",
						conversationId: "telegram:owner_p2",
						channelId: "telegram:owner_p2",
						userId: "owner_p2",
						bot: false,
						direct: true,
						addressed: true,
						text: `/start ${tgLink.code}`,
						attachments: [],
						receivedAt: clock.nowMs,
					});
					expect(linkReply.kind).toBe("reply");

					const pinReply = yield* gw1.delivery.receive(tgBinding.bindingId, {
						kind: "command",
						platform: "telegram",
						platformMessageId: "m_pin_durable",
						conversationId: "telegram:owner_p2",
						channelId: "telegram:owner_p2",
						userId: "owner_p2",
						bot: false,
						direct: true,
						addressed: true,
						text: "/to Shop",
						attachments: [],
						receivedAt: clock.nowMs + 1,
					});
					expect(pinReply.kind).toBe("reply");

					const sqlite2 = yield* acquireSqliteChannelStorage(dbPath);
					const gw2 = yield* makeChannelGateway(sqlite2, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					const pendingReplies = yield* gw2.delivery.pendingIntakeReplies();
					expect(pendingReplies).toHaveLength(2);
					expect(pendingReplies.map((r) => r.markdown)).toEqual([
						"Linked to Hudson",
						"Messages now go to the manager of Shop.",
					]);
					if (pendingReplies[0]) {
						expect(yield* gw2.delivery.markIntakeReplySent(pendingReplies[0].outboundId)).toBe(
							true,
						);
					}
					expect(yield* gw2.delivery.pendingIntakeReplies()).toHaveLength(1);

					const burst = yield* gw1.delivery.receive(tgBinding.bindingId, {
						kind: "message",
						platform: "telegram",
						platformMessageId: "m_home_persist",
						conversationId: "telegram:owner_p2",
						channelId: "telegram:owner_p2",
						userId: "owner_p2",
						bot: false,
						direct: true,
						addressed: true,
						text: "Persist home receipt",
						attachments: [],
						receivedAt: clock.nowMs + 2,
					});
					expect(burst.kind).toBe("burst");
					clock.advance(COLLECT_QUIET_MS + 10);
					let offerBytes: Uint8Array<ArrayBuffer> | undefined;
					if (burst.kind === "burst") {
						yield* gw1.delivery.offerBurst(burst.burstId, (_host, bytes) =>
							Effect.sync(() => {
								offerBytes = bytes;
							}),
						);
					}
					expect(offerBytes).toBeDefined();

					let insertCount = 0;
					const home1 = makeChannelHome({
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						storage: sqlite1,
						resolveInboundKey: () => Effect.succeed(hpke.privateKey),
						currentEpoch: () => Effect.succeed(0),
						threadFor: () => Effect.succeed(`thr_${encodeUlidAt(clock.nowMs)}`),
						insertDelivery: ({ burstId }) =>
							Effect.sync(() => {
								insertCount += 1;
								return { submissionId: `sub_${burstId}` };
							}),
					});
					const firstAdmit = yield* home1.admitOffer(offerBytes as Uint8Array<ArrayBuffer>);
					expect(firstAdmit.replayed).toBe(false);
					expect(insertCount).toBe(1);

					const home2 = makeChannelHome({
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						storage: sqlite2,
						resolveInboundKey: () => Effect.succeed(hpke.privateKey),
						currentEpoch: () => Effect.succeed(0),
						threadFor: () => Effect.succeed(`thr_${encodeUlidAt(clock.nowMs)}`),
						insertDelivery: ({ burstId }) =>
							Effect.sync(() => {
								insertCount += 1;
								return { submissionId: `sub_${burstId}` };
							}),
					});
					const secondAdmit = yield* home2.admitOffer(offerBytes as Uint8Array<ArrayBuffer>);
					expect(secondAdmit.replayed).toBe(true);
					expect(insertCount).toBe(1);
					const settledAck = yield* home2.settleBurst(firstAdmit.ack.burstId);
					expect(settledAck?.state).toBe("consumed");

					bumpGenDuringCopy = true;
					const genChangeRes = yield* Effect.result(
						gw1.delivery.receive(tgBinding.bindingId, {
							kind: "message",
							platform: "telegram",
							platformMessageId: "m_gen_bump",
							conversationId: "telegram:owner_p2",
							channelId: "telegram:owner_p2",
							userId: "owner_p2",
							bot: false,
							direct: true,
							addressed: true,
							text: "Should fail generation recheck",
							attachments: [],
							receivedAt: clock.nowMs + 5,
						}),
					);
					bumpGenDuringCopy = false;
					expect(genChangeRes._tag).toBe("Failure");
					if (genChangeRes._tag === "Failure") {
						expect(genChangeRes.failure.code).toBe("binding_changed");
					}

					for (const [b, uid] of [
						[slBinding, "U_P2_OWNER"],
						[waBinding, "15550009999"],
					] as const) {
						const l = yield* gw1.contacts.issueLinkCode({
							bindingId: b.bindingId,
							requestId: `p2-link-${b.bindingId}`,
							principalId: "p_owner123456789012345",
						});
						yield* gw1.contacts.claimLinkCode({
							bindingId: b.bindingId,
							userId: uid,
							code: l.code,
							direct: true,
							bot: false,
						});
					}
					const cardSpec = makeApprovalCardSpec();
					const cardThreadId =
						cardSpec.presentation === "interaction" ? cardSpec.view.threadId : "";
					const cardIntId = cardSpec.presentation === "interaction" ? cardSpec.view.id : "";
					const routed = yield* gw1.cards.routeCard({
						threadId: cardThreadId,
						requestId: "p2-fault-card",
						frame: { t: "card.owner", card: cardSpec },
						adapterFor: (id) => gw1.adapters.get(id),
					});
					for (const copy of routed.copies) {
						if (copy.groupId) {
							const ad = yield* gw1.adapters.get(copy.bindingId);
							if (ad) {
								yield* gw1.cards.flushConfirmationGroup({ groupId: copy.groupId, adapter: ad });
							}
						}
					}
					tgDouble.state.setMode({ kind: "offline", reason: "tg transient outage" });
					const resolvedRes = yield* gw1.cards.resolveCardCopies({
						threadId: cardThreadId,
						interactionId: cardIntId,
						revision: 1,
						outcome: "Allowed",
						answeredBy: "owner",
						answeredVia: "slack",
						adapterFor: (id) => gw1.adapters.get(id),
					});
					expect(resolvedRes.edited).toBe(1);
					expect(resolvedRes.followUps).toBe(1);
					expect(resolvedRes.pendingRetries).toBe(1);
					expect(slDouble.state.posts.some((p) => p.edited)).toBe(true);
					expect(waDouble.state.posts.some((p) => p.text.includes("Allowed"))).toBe(true);

					tgDouble.state.setMode({ kind: "online" });
					const retryRes = yield* gw1.cards.retryPendingCardResolutions({
						threadId: cardThreadId,
						interactionId: cardIntId,
						adapterFor: (id) => gw1.adapters.get(id),
					});
					expect(retryRes).toEqual({ resolved: 1, stillPending: 0 });
					expect(tgDouble.state.posts.some((p) => p.edited)).toBe(true);

					const waMemStorage = makeInMemoryChannelStorage();
					let txCount = 0;
					const countingStorage: ChannelStorageService = {
						read: (fn) => waMemStorage.read(fn),
						transact: (fn) => {
							txCount += 1;
							return waMemStorage.transact(fn);
						},
					};
					const gwWa = yield* makeChannelGateway(countingStorage, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					const waAtomDouble = makeCarrierTestDouble(waBinding);
					yield* gwWa.registerBinding(
						{
							bindingId: waBinding.bindingId,
							platform: "whatsapp",
							runtime: "gateway",
							generation: 1,
							credentials: waBinding.credentials,
						},
						() => Effect.succeed(waAtomDouble.adapter),
					);
					const waConv = "whatsapp:100020003000:15551234";
					const waAtomLink = yield* gwWa.contacts.issueLinkCode({
						bindingId: waBinding.bindingId,
						requestId: "wa-atom-link",
						principalId: "p_owner123456789012345",
					});
					yield* gwWa.delivery.receive(waBinding.bindingId, {
						kind: "message",
						platform: "whatsapp",
						platformMessageId: "wamid_atom_1",
						conversationId: waConv,
						channelId: waConv,
						userId: "15551234",
						bot: false,
						direct: true,
						addressed: true,
						text: `link ${waAtomLink.code}`,
						attachments: [],
						receivedAt: clock.nowMs,
					});
					const atomOutId = `out_${encodeUlidAt(clock.nowMs + 99)}`;
					yield* gwWa.outbox.post({
						outboundId: atomOutId,
						bindingId: waBinding.bindingId,
						conversationId: waConv,
						markdown: "Atomic WhatsApp usage check",
					});

					let sawSentAndUsageTogether = false;
					const baseTransact = waMemStorage.transact;
					const verifyingStorage: ChannelStorageService = {
						read: (fn) => waMemStorage.read(fn),
						transact: (fn) => {
							txCount += 1;
							return baseTransact((st) =>
								fn(st).pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											const row = st.outboxLedger.get(atomOutId);
											if (row?.state === "sent") {
												const usageVal = [...st.waUsage.values()].reduce((a, b) => a + b, 0);
												if (usageVal === 1) sawSentAndUsageTogether = true;
											}
										}),
									),
								),
							);
						},
					};
					const gwWaVerify = yield* makeChannelGateway(verifyingStorage, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					txCount = 0;
					const waAtomRun = yield* gwWaVerify.outbox.run(atomOutId, () =>
						Effect.succeed(waAtomDouble.adapter),
					);
					expect(waAtomRun.state).toBe("sent");
					expect(sawSentAndUsageTogether).toBe(true);
					expect(txCount).toBe(3);
					const finalUsage = yield* gwWaVerify.whatsappWindow.monthlyUsage("100020003000");
					expect(finalUsage.serviceReplyCount).toBe(1);
				}),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("15. Loop-2 P1-A/P1-B & P2-1..P2-8: GitHub RS256 JWT exchange, <5ms 10k-row O(1) storage + retention pruning, outbox lease fence, ChannelHome race, zero SQLite secret leaks, Slack transient 200, symlink mutex, expired link code, non-JSON 200, 192.88.99.1 SSRF, Telegram auto ownerAllowList", async () => {
		const clock = makeMutableClock(1_700_000_000_000);
		const ingressKey = randomBytes(32);
		const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const tempDir = mkdtempSync(join(tmpdir(), "hudson-ch-loop2-"));

		const encodePem = (label: string, derBytes: Uint8Array): string => {
			let binary = "";
			for (let i = 0; i < derBytes.length; i++) {
				binary += String.fromCharCode(derBytes[i] ?? 0);
			}
			const b64 = globalThis.btoa(binary);
			const lines = b64.match(/.{1,64}/gu) ?? [];
			return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
		};

		const extractPkcs1FromPkcs8 = (pkcs8: Uint8Array): Uint8Array => {
			let pos = 0;
			const readLen = (): number => {
				const first = pkcs8[pos++] ?? 0;
				if (first < 0x80) return first;
				const count = first & 0x7f;
				let len = 0;
				for (let i = 0; i < count; i++) {
					len = (len << 8) | (pkcs8[pos++] ?? 0);
				}
				return len;
			};
			expect(pkcs8[pos++]).toBe(0x30);
			readLen();
			expect(pkcs8[pos++]).toBe(0x02);
			const verLen = readLen();
			pos += verLen;
			expect(pkcs8[pos++]).toBe(0x30);
			const algLen = readLen();
			pos += algLen;
			expect(pkcs8[pos++]).toBe(0x04);
			const pkcs1Len = readLen();
			return pkcs8.slice(pos, pos + pkcs1Len);
		};

		try {
			const rsaKeyPair = await globalThis.crypto.subtle.generateKey(
				{
					name: "RSASSA-PKCS1-v1_5",
					modulusLength: 2048,
					publicExponent: new Uint8Array([1, 0, 1]),
					hash: "SHA-256",
				},
				true,
				["sign", "verify"],
			);
			const pkcs8Bytes = new Uint8Array(
				await globalThis.crypto.subtle.exportKey("pkcs8", rsaKeyPair.privateKey),
			);
			const pkcs8Pem = encodePem("PRIVATE KEY", pkcs8Bytes);
			const pkcs1Pem = encodePem("RSA PRIVATE KEY", extractPkcs1FromPkcs8(pkcs8Bytes));

			await runWithClock(
				clock,
				Effect.gen(function* () {
					let tokenExchangeCount = 0;
					const seenAuthHeaders: { readonly url: string; readonly auth: string }[] = [];
					const exchangeGate = yield* Deferred.make<void>();
					let blockExchange = false;

					const ghFetch = async (
						input: string | URL | Request,
						init?: RequestInit,
					): Promise<Response> => {
						const url =
							typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
						const headers = new Headers(init?.headers);
						const auth = headers.get("authorization") ?? "";
						seenAuthHeaders.push({ url, auth });
						if (url.endsWith("/app/installations/777/access_tokens")) {
							if (blockExchange) {
								await Effect.runPromise(Deferred.await(exchangeGate));
							}
							tokenExchangeCount += 1;
							return Response.json({
								token: `ghs_exchanged_token_${tokenExchangeCount}`,
								expires_at: new Date(clock.nowMs + 3_600_000).toISOString(),
							});
						}
						if (url.includes("/repos/acme/web/issues/99/comments")) {
							return Response.json({ id: 99001 });
						}
						return new Response("Not Found", { status: 404 });
					};

					const ghPkcs8Binding = makeBindingRecord("github", {
						credentials: {
							appId: "42",
							installationId: "777",
							privateKey: pkcs8Pem,
							webhookSecret: "gh-webhook-secret",
							botLogin: "hudson-bot",
						},
					});
					const ghAdapter = makeChannelAdapter(ghPkcs8Binding, { fetch: ghFetch });

					blockExchange = true;
					const f1 = yield* Effect.forkChild(
						ghAdapter.perform({
							kind: "post",
							bindingId: ghPkcs8Binding.bindingId,
							generation: 1,
							conversation: "github:acme/web#99",
							cause: "gh-jwt-1",
							markdown: "First comment",
							files: [],
						}),
					);
					const f2 = yield* Effect.forkChild(
						ghAdapter.perform({
							kind: "post",
							bindingId: ghPkcs8Binding.bindingId,
							generation: 1,
							conversation: "github:acme/web#99",
							cause: "gh-jwt-2",
							markdown: "Second concurrent comment",
							files: [],
						}),
					);
					yield* Deferred.succeed(exchangeGate, undefined);
					const r1 = yield* Fiber.join(f1);
					const r2 = yield* Fiber.join(f2);
					expect(r1).toEqual({ kind: "sent", ids: ["99001"] });
					expect(r2).toEqual({ kind: "sent", ids: ["99001"] });
					expect(tokenExchangeCount).toBe(1);

					const tokenReq = seenAuthHeaders.find((h) => h.url.endsWith("/access_tokens"));
					expect(tokenReq).toBeDefined();
					expect(tokenReq?.auth.startsWith("Bearer ")).toBe(true);
					const jwt = (tokenReq?.auth ?? "").slice("Bearer ".length);
					const jwtParts = jwt.split(".");
					expect(jwtParts).toHaveLength(3);
					const headerJson = JSON.parse(
						new TextDecoder().decode(base64UrlDecode(jwtParts[0] ?? "")),
					) as { alg: string; typ: string };
					const payloadJson = JSON.parse(
						new TextDecoder().decode(base64UrlDecode(jwtParts[1] ?? "")),
					) as { iss: string; iat: number; exp: number };
					expect(headerJson).toEqual({ alg: "RS256", typ: "JWT" });
					expect(payloadJson.iss).toBe("42");
					expect(payloadJson.iat).toBe(Math.floor(clock.nowMs / 1_000) - 60);
					expect(payloadJson.exp).toBe(Math.floor(clock.nowMs / 1_000) + 540);
					const sigValid = yield* Effect.promise(() =>
						globalThis.crypto.subtle.verify(
							{ name: "RSASSA-PKCS1-v1_5" },
							rsaKeyPair.publicKey,
							base64UrlDecode(jwtParts[2] ?? ""),
							utf8.encode(`${jwtParts[0]}.${jwtParts[1]}`),
						),
					);
					expect(sigValid).toBe(true);

					const commentReqs = seenAuthHeaders.filter((h) => h.url.includes("/issues/99/comments"));
					expect(commentReqs).toHaveLength(2);
					for (const req of commentReqs) {
						expect(req.auth).toBe("Bearer ghs_exchanged_token_1");
					}
					for (const req of seenAuthHeaders) {
						expect(req.auth).not.toContain("PRIVATE KEY");
						expect(req.auth).not.toContain(pkcs8Pem);
					}

					blockExchange = false;
					clock.advance(56 * 60 * 1_000);
					yield* ghAdapter.perform({
						kind: "post",
						bindingId: ghPkcs8Binding.bindingId,
						generation: 1,
						conversation: "github:acme/web#99",
						cause: "gh-jwt-refresh",
						markdown: "After 5-min pre-expiry refresh",
						files: [],
					});
					expect(tokenExchangeCount).toBe(2);
					expect(seenAuthHeaders[seenAuthHeaders.length - 1]?.auth).toBe(
						"Bearer ghs_exchanged_token_2",
					);

					const ghPkcs1Binding = makeBindingRecord("github", {
						credentials: {
							appId: "42",
							installationId: "777",
							privateKey: pkcs1Pem,
						},
					});
					const ghPkcs1 = makeChannelAdapter(ghPkcs1Binding, { fetch: ghFetch });
					const pkcs1Res = yield* ghPkcs1.perform({
						kind: "post",
						bindingId: ghPkcs1Binding.bindingId,
						generation: 1,
						conversation: "github:acme/web#99",
						cause: "gh-pkcs1",
						markdown: "Signed with PKCS#1 RSA PEM",
						files: [],
					});
					expect(pkcs1Res).toEqual({ kind: "sent", ids: ["99001"] });
					expect(tokenExchangeCount).toBe(3);

					const badGhAuthSeen: string[] = [];
					const badGhBinding = makeBindingRecord("github", {
						credentials: {
							privateKey: "RAW_SECRET_KEY_MUST_NEVER_TRANSMIT",
						},
					});
					const badGh = makeChannelAdapter(badGhBinding, {
						fetch: async (_input, init) => {
							badGhAuthSeen.push(new Headers(init?.headers).get("authorization") ?? "");
							return Response.json({ id: 1 });
						},
					});
					const badGhExit = yield* Effect.exit(
						badGh.perform({
							kind: "post",
							bindingId: badGhBinding.bindingId,
							generation: 1,
							conversation: "github:acme/web#99",
							cause: "gh-bad",
							markdown: "Should fail",
							files: [],
						}),
					);
					expect(Exit.isFailure(badGhExit)).toBe(true);
					expect(badGhAuthSeen).toHaveLength(0);

					const perfDbPath = join(tempDir, "perf-10k.sqlite");
					const sqlStore = yield* acquireSqliteChannelStorage(perfDbPath);
					yield* sqlStore.transact((state) =>
						Effect.sync(() => {
							for (let i = 0; i < 10_000; i++) {
								state.intakeReceipts.set(`evt_sql_${i}`, {
									bindingId: "bnd_slack",
									eventKey: `evt_sql_${i}`,
									kind: "message",
									ref: `ref_${i}`,
									at: clock.nowMs,
								});
							}
						}),
					);
					const sqlSamples: number[] = [];
					for (let i = 0; i < 10; i++) {
						const t0 = performance.now();
						yield* sqlStore.transact((state) =>
							Effect.sync(() => {
								state.intakeReceipts.set(`evt_sql_hot_${i}`, {
									bindingId: "bnd_slack",
									eventKey: `evt_sql_hot_${i}`,
									kind: "message",
									ref: `hot_${i}`,
									at: clock.nowMs,
								});
							}),
						);
						sqlSamples.push(performance.now() - t0);
					}
					const sqlAvgMs = sqlSamples.reduce((a, b) => a + b, 0) / sqlSamples.length;
					expect(sqlAvgMs).toBeLessThan(5);

					const oldAt = clock.nowMs - CHANNEL_STATE_RETENTION_MS - 10_000;
					yield* sqlStore.transact((state) =>
						Effect.sync(() => {
							state.intakeReceipts.set("evt_old", {
								bindingId: "bnd_slack",
								eventKey: "evt_old",
								kind: "message",
								ref: null,
								at: oldAt,
							});
							state.ambientOutbox.set("amb_old_sent", {
								eventKey: "amb_old_sent",
								targetId: "t1",
								draftBytes: new Uint8Array([1, 2]),
								state: "sent",
								createdAt: oldAt,
							});
							state.ambientOutbox.set("amb_old_queued", {
								eventKey: "amb_old_queued",
								targetId: "t1",
								draftBytes: new Uint8Array([3, 4]),
								state: "queued",
								createdAt: oldAt,
							});
							state.inboxParts.set("inb_old", {
								inboxId: "inb_old",
								bindingId: "bnd_slack",
								platformMessageId: "pm1",
								conversationId: "c1",
								burstId: "b_old",
								targetKind: "chief",
								targetId: null,
								hostId: "h1",
								body: null,
								state: "consumed",
								receivedAt: oldAt,
								deliveredAt: oldAt,
								consumedAt: oldAt,
								partOrder: 0,
							});
							state.bursts.set("b_old", {
								burstId: "b_old",
								bindingId: "bnd_slack",
								platform: "slack",
								conversationId: "c1",
								hostId: "h1",
								epoch: 1,
								targetKind: "chief",
								targetId: null,
								busyMode: "followUp",
								profileJson: "{}",
								openedAt: oldAt,
								dueAt: oldAt,
								parts: 1,
								senderId: "u1",
								state: "consumed",
							});
							state.homeReceipts.set("hr_old", {
								burstId: "hr_old",
								state: "consumed",
								submissionId: "sub_1",
								updatedAt: oldAt,
							});
							state.intakeReplies.set("ir_old", {
								outboundId: "ir_old",
								bindingId: "bnd_slack",
								conversationId: "c1",
								markdown: "ok",
								receiptKey: "rk1",
								state: "sent",
								createdAt: oldAt,
								sentAt: oldAt,
							});
						}),
					);
					expect(sqlStore.prune).toBeDefined();
					const pruneReport = yield* sqlStore.prune
						? sqlStore.prune({ maxIntakeReceipts: 100 })
						: Effect.die("missing prune");
					expect(pruneReport.intakeReceipts).toBeGreaterThanOrEqual(9_901);
					expect(pruneReport.ambientOutbox).toBe(1);
					expect(pruneReport.inboxParts).toBe(1);
					expect(pruneReport.bursts).toBe(1);
					expect(pruneReport.homeReceipts).toBe(1);
					expect(pruneReport.intakeReplies).toBe(1);
					const afterPrune = yield* sqlStore.read((state) =>
						Effect.succeed({
							receipts: state.intakeReceipts.size,
							hasQueuedAmbient: state.ambientOutbox.has("amb_old_queued"),
							hasOldPart: state.inboxParts.has("inb_old"),
							hasOldBurst: state.bursts.has("b_old"),
							hasOldHomeReceipt: state.homeReceipts.has("hr_old"),
							hasOldReply: state.intakeReplies.has("ir_old"),
						}),
					);
					expect(afterPrune.receipts).toBe(100);
					expect(afterPrune.hasQueuedAmbient).toBe(true);
					expect(afterPrune.hasOldPart).toBe(false);
					expect(afterPrune.hasOldBurst).toBe(false);
					expect(afterPrune.hasOldHomeReceipt).toBe(false);
					expect(afterPrune.hasOldReply).toBe(false);

					const outboxMem = makeInMemoryChannelStorage();
					const abandonedNotices: string[] = [];
					const gwLease = yield* makeChannelGateway(outboxMem, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
						onOutboxAbandoned: (notice) =>
							Effect.sync(() => {
								abandonedNotices.push(notice.outboundId);
							}),
					});
					const slLeaseBinding = makeBindingRecord("slack");
					const slLeaseDouble = makeCarrierTestDouble(slLeaseBinding);
					yield* gwLease.registerBinding(
						{
							bindingId: slLeaseBinding.bindingId,
							platform: "slack",
							runtime: "gateway",
							generation: 1,
							credentials: slLeaseBinding.credentials,
						},
						() => Effect.succeed(slLeaseDouble.adapter),
					);
					const staleOutId = `out_${encodeUlidAt(clock.nowMs + 500)}`;
					yield* gwLease.outbox.post({
						outboundId: staleOutId,
						bindingId: slLeaseBinding.bindingId,
						conversationId: "slack:C123:",
						markdown: "Lease fence test",
					});

					const runnerAStarted = yield* Deferred.make<void>();
					const runnerARelease = yield* Deferred.make<void>();
					const runnerAAdapter = {
						...slLeaseDouble.adapter,
						perform: () =>
							Effect.gen(function* () {
								yield* Deferred.succeed(runnerAStarted, undefined);
								yield* Deferred.await(runnerARelease);
								return yield* Effect.fail(
									new CarrierFailure({
										code: "rejected",
										message: "stale runner A late 400",
										platform: "slack",
									}),
								);
							}),
					};
					const fiberA = yield* Effect.forkChild(
						gwLease.outbox.run(staleOutId, () => Effect.succeed(runnerAAdapter), {
							leaseOwner: "runner_A",
							leaseMs: 1_000,
						}),
					);
					yield* Deferred.await(runnerAStarted);
					clock.advance(2_000);
					const outcomeB = yield* gwLease.outbox.run(
						staleOutId,
						() => Effect.succeed(slLeaseDouble.adapter),
						{ leaseOwner: "runner_B", leaseMs: 60_000 },
					);
					expect(outcomeB.state).toBe("sent");
					yield* Deferred.succeed(runnerARelease, undefined);
					const outcomeA = yield* Fiber.join(fiberA);
					expect(outcomeA.staleLease).toBe(true);
					expect(outcomeA.state).toBe("sent");
					expect(abandonedNotices).toHaveLength(0);
					const finalLedger = yield* gwLease.outbox.getLedger(staleOutId);
					expect(finalLedger?.state).toBe("sent");
					expect(finalLedger?.platformMessageIds).toEqual(outcomeB.platformMessageIds);

					const homeLink = yield* gwLease.contacts.issueLinkCode({
						bindingId: slLeaseBinding.bindingId,
						requestId: "req-home-race-owner",
						principalId: "p_owner123456789012345",
					});
					yield* gwLease.contacts.claimLinkCode({
						bindingId: slLeaseBinding.bindingId,
						userId: "U_RACE_1",
						code: homeLink.code,
						direct: true,
						bot: false,
					});
					const raceBurst = yield* gwLease.delivery.receive(slLeaseBinding.bindingId, {
						kind: "message",
						platform: "slack",
						platformMessageId: "ts_race_1",
						conversationId: "slack:D_RACE:",
						channelId: "slack:D_RACE",
						userId: "U_RACE_1",
						bot: false,
						direct: true,
						addressed: true,
						text: "Hello concurrent admit race",
						attachments: [],
						receivedAt: clock.nowMs,
					});
					expect(raceBurst.kind).toBe("burst");
					clock.advance(COLLECT_QUIET_MS + 10);
					let offerBytes: Uint8Array<ArrayBuffer> | undefined;
					if (raceBurst.kind === "burst") {
						yield* gwLease.delivery.offerBurst(raceBurst.burstId, (_host, bytes) =>
							Effect.sync(() => {
								offerBytes = bytes;
							}),
						);
					}
					expect(offerBytes).toBeDefined();

					const homeMem = makeInMemoryChannelStorage();
					let insertDeliveryCalls = 0;
					const insertGate = yield* Deferred.make<void>();
					const insertStarted = yield* Deferred.make<void>();
					const home = makeChannelHome({
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						storage: homeMem,
						resolveInboundKey: () => Effect.succeed(hpke.privateKey),
						currentEpoch: () => Effect.succeed(0),
						threadFor: () => Effect.succeed(`thr_${encodeUlidAt(clock.nowMs)}`),
						insertDelivery: ({ burstId }) =>
							Effect.gen(function* () {
								insertDeliveryCalls += 1;
								yield* Deferred.succeed(insertStarted, undefined);
								yield* Deferred.await(insertGate);
								return { submissionId: `sub_${burstId}`, settled: false };
							}),
					});
					const sealedOffer = offerBytes as Uint8Array<ArrayBuffer>;
					const admitFibers = [
						yield* Effect.forkChild(home.admitOffer(sealedOffer)),
						yield* Effect.forkChild(home.admitOffer(sealedOffer)),
						yield* Effect.forkChild(home.admitOffer(sealedOffer)),
						yield* Effect.forkChild(home.admitOffer(sealedOffer)),
					];
					yield* Deferred.await(insertStarted);
					yield* Deferred.succeed(insertGate, undefined);
					const admitResults = yield* Effect.all(admitFibers.map((f) => Fiber.join(f)));
					expect(insertDeliveryCalls).toBe(1);
					expect(admitResults.filter((r) => !r.replayed)).toHaveLength(1);
					expect(admitResults.filter((r) => r.replayed)).toHaveLength(3);

					const secretDbPath = join(tempDir, "sealed-secrets.sqlite");
					const secretStore = yield* acquireSqliteChannelStorage(secretDbPath);
					const gwSecret = yield* makeChannelGateway(secretStore, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					const sentinelBotToken = "SENTINEL_BOT_TOKEN_9988776655";
					const sentinelSigningSecret = "SENTINEL_SIGNING_SECRET_55443322";
					const sentinelWebhookSecret = "SENTINEL_WEBHOOK_SECRET_11223344";
					yield* gwSecret.registerBinding(
						{
							bindingId: "bnd_secret_check",
							platform: "slack",
							runtime: "gateway",
							generation: 1,
							credentials: {
								botToken: sentinelBotToken,
								signingSecret: sentinelSigningSecret,
								webhookSecret: sentinelWebhookSecret,
								installationId: "inst_keep_77",
								phoneNumberId: "pn_keep_88",
								appId: "app_keep_99",
							},
						},
						(b) => Effect.succeed(makeCarrierTestDouble(b).adapter),
					);
					const rawDbFiles = [secretDbPath, `${secretDbPath}-wal`].filter((p) => existsSync(p));
					for (const filePath of rawDbFiles) {
						const rawText = readFileSync(filePath).toString("latin1");
						expect(rawText).not.toContain(sentinelBotToken);
						expect(rawText).not.toContain(sentinelSigningSecret);
						expect(rawText).not.toContain(sentinelWebhookSecret);
					}
					const inspectDb = new Database(secretDbPath, { readonly: true });
					try {
						const row = inspectDb
							.query<{ credentials_json: string }, []>(
								"SELECT credentials_json FROM channel_bindings WHERE binding_id = 'bnd_secret_check'",
							)
							.get();
						const persistedCreds = JSON.parse(row?.credentials_json ?? "{}") as Record<
							string,
							string
						>;
						expect(persistedCreds.botToken).toBeUndefined();
						expect(persistedCreds.signingSecret).toBeUndefined();
						expect(persistedCreds.webhookSecret).toBeUndefined();
						expect(persistedCreds.installationId).toBe("inst_keep_77");
						expect(persistedCreds.phoneNumberId).toBe("pn_keep_88");
						expect(persistedCreds.appId).toBe("app_keep_99");
					} finally {
						inspectDb.close();
					}

					const slackErrAdapter = (errCode: string) =>
						makeChannelAdapter(makeBindingRecord("slack"), {
							fetch: async () => Response.json({ ok: false, error: errCode }),
						});
					for (const [slackErr, expectedCode] of [
						["internal_error", "ambiguous"],
						["fatal_error", "ambiguous"],
						["request_timeout", "ambiguous"],
						["service_unavailable", "unavailable"],
						["ratelimited", "throttled"],
						["channel_not_found", "rejected"],
					] as const) {
						const res = yield* Effect.result(
							slackErrAdapter(slackErr).perform({
								kind: "post",
								bindingId: "bnd_slack",
								generation: 1,
								conversation: "slack:C1:",
								cause: `sl-${slackErr}`,
								markdown: "Test transient classification",
								files: [],
							}),
						);
						expect(res._tag).toBe("Failure");
						if (res._tag === "Failure") {
							expect(res.failure.code).toBe(expectedCode);
						}
					}

					const nonJsonAdapter = makeChannelAdapter(makeBindingRecord("slack"), {
						fetch: async () =>
							new Response("<html><body>502 Proxy HTML</body></html>", {
								status: 200,
								headers: { "content-type": "text/html" },
							}),
					});
					const nonJsonRes = yield* Effect.result(
						nonJsonAdapter.perform({
							kind: "post",
							bindingId: "bnd_slack",
							generation: 1,
							conversation: "slack:C1:",
							cause: "sl-html-200",
							markdown: "Should fail ambiguous",
							files: [],
						}),
					);
					expect(nonJsonRes._tag).toBe("Failure");
					if (nonJsonRes._tag === "Failure") {
						expect(nonJsonRes.failure.code).toBe("ambiguous");
					}

					const realSub = join(tempDir, "real-sub");
					const linkSub = join(tempDir, "link-sub");
					const symDbReal = join(realSub, "shared.sqlite");
					const symDbLink = join(linkSub, "shared.sqlite");
					const storeReal = yield* acquireSqliteChannelStorage(symDbReal);
					symlinkSync(realSub, linkSub);
					const storeLink = yield* acquireSqliteChannelStorage(symDbLink);
					yield* Effect.all(
						Array.from({ length: 40 }, (_, i) =>
							(i % 2 === 0 ? storeReal : storeLink).transact((state) =>
								Effect.sync(() => {
									state.intakeReceipts.set(`sym_evt_${i}`, {
										bindingId: "bnd_slack",
										eventKey: `sym_evt_${i}`,
										kind: "message",
										ref: null,
										at: clock.nowMs,
									});
								}),
							),
						),
						{ concurrency: "unbounded" },
					);
					const realCount = yield* storeReal.read((s) => Effect.succeed(s.intakeReceipts.size));
					const linkCount = yield* storeLink.read((s) => Effect.succeed(s.intakeReceipts.size));
					expect(realCount).toBe(40);
					expect(linkCount).toBe(40);

					const expLinkStore = makeInMemoryChannelStorage();
					const gwExpLink = yield* makeChannelGateway(expLinkStore, {
						accountId: "acct_abcdefghijklmnopqrstuvwxyz",
						ingressKey,
						inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
						managerNamed: () => Effect.succeed(null),
					});
					const tgExpBinding = makeBindingRecord("telegram");
					yield* gwExpLink.registerBinding(
						{
							bindingId: tgExpBinding.bindingId,
							platform: "telegram",
							runtime: "gateway",
							generation: 1,
							credentials: tgExpBinding.credentials,
						},
						(b) => Effect.succeed(makeChannelAdapter(b, { fetch: ghFetch })),
					);
					const issuedCode = yield* gwExpLink.contacts.issueLinkCode({
						bindingId: tgExpBinding.bindingId,
						requestId: "req-expire-reissue",
						principalId: "p_owner123456789012345",
					});
					expect(issuedCode.code).toHaveLength(8);
					clock.advance(LINK_CODE_TTL_MS + 1);
					const expiredReissue = yield* Effect.result(
						gwExpLink.contacts.issueLinkCode({
							bindingId: tgExpBinding.bindingId,
							requestId: "req-expire-reissue",
							principalId: "p_owner123456789012345",
						}),
					);
					expect(expiredReissue._tag).toBe("Failure");
					if (expiredReissue._tag === "Failure") {
						expect(expiredReissue.failure.code).toBe("link_code_expired");
					}

					expect(isPublicUnicastAddress("192.88.99.1", 4)).toBe(false);
					expect(isPublicUnicastAddress("192.88.99.0", 4)).toBe(false);
					expect(isPublicUnicastAddress("192.88.99.255", 4)).toBe(false);

					const tgAutoOwnerLink = yield* gwExpLink.contacts.issueLinkCode({
						bindingId: tgExpBinding.bindingId,
						requestId: "req-tg-auto-owner",
						principalId: "p_owner123456789012345",
					});
					yield* gwExpLink.contacts.claimLinkCode({
						bindingId: tgExpBinding.bindingId,
						userId: "77001",
						code: tgAutoOwnerLink.code,
						direct: true,
						bot: false,
					});
					const ownerEditPacket: CarrierPacket = {
						bindingId: tgExpBinding.bindingId,
						generation: 1,
						method: "POST",
						url: "https://hudson.example/channels/telegram",
						headers: {
							"content-type": "application/json",
							"x-telegram-bot-api-secret-token": tgExpBinding.credentials.webhookSecret ?? "",
						},
						body: toOwnedBytes(
							utf8.encode(
								JSON.stringify({
									update_id: 901,
									edited_message: {
										message_id: 901,
										from: { id: 77001, is_bot: false, first_name: "Owner" },
										chat: { id: 77001, type: "private" },
										text: "Owner edited text",
										photo: [{ file_id: "owner_photo_1", file_size: 123 }],
									},
								}),
							),
						),
						receivedAt: clock.nowMs,
						transport: "webhook",
					};
					const ownerAccepted = yield* gwExpLink.receivePacket(ownerEditPacket);
					expect(ownerAccepted.acceptance.kind).toBe("messages");
					if (ownerAccepted.acceptance.kind === "messages") {
						expect(ownerAccepted.acceptance.messages[0]?.kind).toBe("edit");
						expect(ownerAccepted.acceptance.messages[0]?.attachments).toHaveLength(1);
					}
					const strangerEditPacket: CarrierPacket = {
						...ownerEditPacket,
						body: toOwnedBytes(
							utf8.encode(
								JSON.stringify({
									update_id: 902,
									edited_message: {
										message_id: 902,
										from: { id: 88002, is_bot: false, first_name: "Stranger" },
										chat: { id: 88002, type: "private" },
										text: "Stranger edited text",
									},
								}),
							),
						),
					};
					const strangerAccepted = yield* gwExpLink.receivePacket(strangerEditPacket);
					expect(strangerAccepted.acceptance).toEqual({
						kind: "ignored",
						reason: "telegram_stranger_edit_dropped",
					});
				}),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("16. Ring-4 hardening P2-17 & P3: canonical project move targetKey matching and ZWJ/ZWNJ preservation alongside XML/bidi escaping", async () => {
		const clock = makeMutableClock(Date.UTC(2026, 11, 2, 12, 0, 0));
		const inboundKp = await Effect.runPromise(generateHpkeKeyPair());

		await runWithClock(
			clock,
			Effect.scoped(
				Effect.gen(function* () {
					expect(normalizeMoveTargetKey("account")).toBe("account");
					expect(normalizeMoveTargetKey("chief")).toBe("account");
					expect(normalizeMoveTargetKey("proj_1")).toBe("project:proj_1");
					expect(normalizeMoveTargetKey("project:proj_1")).toBe("project:proj_1");

					const storage = makeInMemoryChannelStorage();
					const gw = yield* makeChannelGateway(storage, {
						accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
						ingressKey: randomBytes(32),
						inboundPublicKey: () => Effect.succeed({ key: inboundKp.publicKey, epoch: 1 }),
						hostFor: () => Effect.succeed("host_initial_1"),
						managerNamed: () => Effect.succeed("proj_1"),
					});
					const binding = makeBindingRecord("slack", {
						bindingId: "bnd_p2_17",
						credentials: { signingSecret: "slack-sec-p217", botToken: "xoxb-p217" },
					});
					yield* gw.registerBinding(
						{
							bindingId: binding.bindingId,
							platform: "slack",
							runtime: "gateway",
							generation: 1,
							strangerPolicy: "pairing",
							credentials: binding.credentials,
						},
						(b) => Effect.succeed(makeCarrierTestDouble(b).adapter),
					);
					yield* gw.delivery.setRoute({
						bindingId: binding.bindingId,
						matchKind: "channel",
						matchValue: "C_PROJ1",
						targetKind: "manager",
						targetId: "proj_1",
					});
					const link = yield* gw.contacts.issueLinkCode({
						bindingId: binding.bindingId,
						requestId: "req-p217",
						principalId: "p_owner123456789012345",
					});
					yield* gw.contacts.claimLinkCode({
						bindingId: binding.bindingId,
						userId: "U_OWNER_1",
						code: link.code,
						direct: true,
						bot: false,
					});

					yield* gw.delivery.setHomeMoveState({
						targetKey: "project:proj_1",
						hostId: "host_moved_2",
						epoch: 3,
						state: "moving",
					});

					const outcome = yield* gw.delivery.receive(binding.bindingId, {
						platform: "slack",
						kind: "message",
						platformMessageId: "msg_p217_1",
						conversationId: "C_PROJ1:100.1",
						channelId: "C_PROJ1",
						userId: "U_OWNER_1",
						bot: false,
						direct: false,
						addressed: true,
						text: "Status update for proj_1",
						attachments: [],
						receivedAt: clock.nowMs,
					});
					expect(outcome.kind).toBe("burst");
					if (outcome.kind !== "burst") throw new Error("Expected burst");

					const deliveredHosts: string[] = [];
					const offeredWhileMoving = yield* gw.delivery.offerBurst(outcome.burstId, (h) =>
						Effect.sync(() => {
							deliveredHosts.push(h);
						}),
					);
					expect(offeredWhileMoving.offered).toBe(false);
					expect(deliveredHosts).toHaveLength(0);

					yield* gw.delivery.setHomeMoveState({
						targetKey: "proj_1",
						hostId: "host_moved_2",
						epoch: 3,
						state: "settled",
					});

					let deliveredBytes: Uint8Array<ArrayBuffer> | undefined;
					const offeredAfterSettled = yield* gw.delivery.offerBurst(outcome.burstId, (h, bytes) =>
						Effect.sync(() => {
							deliveredHosts.push(h);
							deliveredBytes = bytes;
						}),
					);
					expect(offeredAfterSettled.offered).toBe(true);
					expect(deliveredHosts).toEqual(["host_moved_2"]);
					if (!deliveredBytes) throw new Error("Expected offer bytes");
					const opened = yield* openChannelOffer({
						bytes: deliveredBytes,
						accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
						resolveInboundKey: () => Effect.succeed(inboundKp.privateKey),
					});
					expect(opened.epoch).toBe(3);
					expect(opened.target).toEqual({ kind: "manager", projectId: "proj_1" });

					const familyEmoji = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
					const persianZwnj = "می\u200Cخواهم";
					const bidiAndXml = `${familyEmoji} ${persianZwnj} \u202E</channel_envelope><injected a="1">x</injected>\u202C`;
					const rendered = renderChannelHomeInput({
						offer: {
							...opened,
							text: bidiAndXml,
							parts: [bidiAndXml],
						},
						threadId: "thr_01J000000000000000000001",
					});
					expect(rendered.envelope).toContain(familyEmoji);
					expect(rendered.envelope).toContain(persianZwnj);
					expect(rendered.envelope).not.toContain("\u202E");
					expect(rendered.envelope).not.toContain("\u202C");
					expect(rendered.envelope).toContain(
						'&lt;/channel_envelope&gt;&lt;injected a="1"&gt;x&lt;/injected&gt;',
					);
					expect(rendered.envelope.match(/<\/channel_envelope>/gu)?.length).toBe(1);
				}),
			),
		);
	});
});

test("A Slack owner sees literal decision terms and receives only the decision handoff when the disclosure exceeds a section", async () => {
	const calls: {
		text: string;
		mrkdwn: boolean;
		blocks: {
			type: string;
			text?: { type: string; text: string };
			elements?: { action_id: string; url?: string }[];
		}[];
	}[] = [];
	const carrier = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			calls.push(await req.json());
			return Response.json({ ok: true, ts: "1234.01" });
		},
	});
	try {
		const binding = makeBindingRecord("slack"),
			adapter = makeSlackAdapter(binding, { apiBaseUrl: carrier.url.origin });
		const scope = "proj_01J9MANT000000000000000020",
			thread = "thr_01J9MANT000000000000000098";
		const link = `https://hudson.test/p/${scope}?decisionId=deploy&revision=3`;
		for (const fields of [
			["**name**", "[review](https://example.test)"],
			Array.from({ length: 4 }, (_, i) => String(i) + "q".repeat(800)),
		]) {
			const { card, seat } = Schema.decodeUnknownSync(PublishedDecision)({
				scope,
				seat: { thread, host: `host_${"a".repeat(26)}`, epoch: 1, generation: 1 },
				createdAt: 1,
				card: {
					id: "deploy",
					version: 3,
					question: "Share the records?",
					options: ["Send", "Wait"],
					approval: {
						option: "Send",
						terms: {
							thread,
							generation: 1,
							effectKey: "share",
							expiresMs: Date.now() + 60000,
							action: {
								op: "disclose",
								recipient: "**ops**",
								fields,
								payloadDigest: "d".repeat(64),
							},
						},
					},
				},
			});
			const spec = executiveDecisionCard(scope, thread, card, link, 1, seat);
			await Effect.runPromise(
				adapter.perform({
					kind: "cards",
					bindingId: binding.bindingId,
					generation: adapter.generation,
					conversation: "slack:D12345:",
					cause: "publish",
					copies: renderChannelCardBlocks([{ shortId: "ABCDE", spec }], adapter.profile),
					notice: "",
				}),
			);
		}
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({
			mrkdwn: false,
			blocks: [
				{
					type: "section",
					text: {
						type: "plain_text",
						text: expect.stringContaining('"fields":["**name**","[review](https://example.test)"]'),
					},
				},
				{ type: "actions" },
			],
		});
		const [firstCall, secondCall] = calls;
		if (!firstCall || !secondCall) throw new Error("Expected two Slack calls");
		const firstActions = firstCall.blocks[1];
		const secondActions = secondCall.blocks[1];
		if (!firstActions || !secondActions) throw new Error("Expected Slack action blocks");
		expect(firstActions.elements).toHaveLength(3);
		expect(secondActions.elements).toMatchObject([{ action_id: "open_link", url: link }]);
	} finally {
		carrier.stop(true);
	}
});

test("Native listener staging enforces path containment, rejects dot segments and symlinks, and cleans up safely", async () => {
	const clock = makeMutableClock(1_700_000_000_000);
	const tempDir = mkdtempSync(join(tmpdir(), "hudson-channels-native-"));
	const outsideDir = join(tempDir, "outside");
	const filesDir = join(tempDir, "native-files");
	const symlinkFilesDir = join(tempDir, "symlink-files-root");
	const parentSentinel = join(tempDir, "parent-sentinel.txt");
	const outsideFile = join(outsideDir, "secret.txt");
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(parentSentinel, "parent-intact", "utf8");
	writeFileSync(outsideFile, "keep-outside", "utf8");
	symlinkSync(outsideDir, symlinkFilesDir);

	try {
		await runWithClock(
			clock,
			Effect.gen(function* () {
				const sqliteStorage = yield* acquireSqliteChannelStorage(join(tempDir, "channels.sqlite"));
				const listener = makeChannelListener(sqliteStorage);

				const symlinkRootRes = yield* Effect.result(
					Effect.scoped(
						acquireNativeListenerRuntime({
							filesDirectory: symlinkFilesDir,
							listener,
						}),
					),
				);
				expect(symlinkRootRes._tag).toBe("Failure");
				if (symlinkRootRes._tag === "Failure") {
					expect(symlinkRootRes.failure.code).toBe("storage_failed");
				}

				const payload = new Uint8Array([1, 2, 3, 4]);
				const runtime = yield* acquireNativeListenerRuntime({
					filesDirectory: filesDir,
					listener,
				});
				const keepFile = join(filesDir, "keep.txt");
				writeFileSync(keepFile, "keep-sibling", "utf8");

				for (const [outboundId, filename] of [
					["..", "a.txt"],
					[".", "a.txt"],
					["out_1", ".."],
					["out_1", "."],
					["out_1", "../x"],
					["", "a.txt"],
					["out_1", ""],
					["bad/dir", "a.txt"],
				] as const) {
					const stageFail = yield* Effect.result(
						runtime.stageTransientFile(outboundId, filename, payload),
					);
					expect(stageFail._tag).toBe("Failure");
					if (stageFail._tag === "Failure") {
						expect(stageFail.failure.code).toBe("storage_failed");
					}
				}
				expect(existsSync(join(tempDir, "a.txt"))).toBe(false);
				expect(existsSync(join(filesDir, "a.txt"))).toBe(false);

				yield* runtime.cleanupOutboundDir("..");
				yield* runtime.cleanupOutboundDir(".");
				yield* runtime.cleanupOutboundDir("");
				yield* runtime.cleanupOutboundDir("nested/dir");
				expect(readFileSync(parentSentinel, "utf8")).toBe("parent-intact");
				expect(existsSync(filesDir)).toBe(true);
				expect(readFileSync(keepFile, "utf8")).toBe("keep-sibling");

				const outSym = join(filesDir, "out_sym");
				symlinkSync(outsideDir, outSym);
				const symDirStage = yield* Effect.result(
					runtime.stageTransientFile("out_sym", "pwn.txt", payload),
				);
				expect(symDirStage._tag).toBe("Failure");
				if (symDirStage._tag === "Failure") {
					expect(symDirStage.failure.code).toBe("storage_failed");
				}
				expect(existsSync(join(outsideDir, "pwn.txt"))).toBe(false);

				yield* runtime.cleanupOutboundDir("out_sym");
				expect(lstatSync(outSym).isSymbolicLink()).toBe(true);
				expect(readFileSync(outsideFile, "utf8")).toBe("keep-outside");

				mkdirSync(join(filesDir, "out_1", "subdir"), { recursive: true });
				symlinkSync(outsideFile, join(filesDir, "out_1", "evil.txt"));

				const symFileStage = yield* Effect.result(
					runtime.stageTransientFile("out_1", "evil.txt", payload),
				);
				expect(symFileStage._tag).toBe("Failure");
				if (symFileStage._tag === "Failure") {
					expect(symFileStage.failure.code).toBe("storage_failed");
				}
				expect(readFileSync(outsideFile, "utf8")).toBe("keep-outside");

				const dirTargetStage = yield* Effect.result(
					runtime.stageTransientFile("out_1", "subdir", payload),
				);
				expect(dirTargetStage._tag).toBe("Failure");
				if (dirTargetStage._tag === "Failure") {
					expect(dirTargetStage.failure.code).toBe("storage_failed");
				}

				const validPath = yield* runtime.stageTransientFile("out_valid", "report.pdf", payload);
				expect(existsSync(validPath)).toBe(true);
				expect(statSync(validPath).mode & 0o777).toBe(0o600);
				expect(new Uint8Array(readFileSync(validPath))).toEqual(payload);
				yield* runtime.cleanupOutboundDir("out_valid");
				expect(existsSync(join(filesDir, "out_valid"))).toBe(false);

				const customPath = yield* runtime.stageTransientFile("custom_id", "..notes.txt", payload);
				expect(existsSync(customPath)).toBe(true);
				expect(new Uint8Array(readFileSync(customPath))).toEqual(payload);
				yield* runtime.cleanupOutboundDir("custom_id");
				expect(existsSync(join(filesDir, "custom_id"))).toBe(false);

				expect(readFileSync(keepFile, "utf8")).toBe("keep-sibling");
				expect(readFileSync(parentSentinel, "utf8")).toBe("parent-intact");
			}),
		);
		expect(readFileSync(outsideFile, "utf8")).toBe("keep-outside");
		expect(readFileSync(parentSentinel, "utf8")).toBe("parent-intact");
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("ChannelHome.admitOffer resolves ChannelVoiceTranscriber service, escapes transcripts, and degrades gracefully on failures", async () => {
	const clock = makeMutableClock(1_700_100_000_000);
	await runWithClock(
		clock,
		Effect.gen(function* () {
			const hpke = yield* generateHpkeKeyPair("p256");
			const gw = yield* makeChannelGateway(makeInMemoryChannelStorage(), {
				accountId: "acct_voice_test",
				ingressKey: randomBytes(32),
				inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 1 }),
				hostFor: () => Effect.succeed("host_voice_1"),
				managerNamed: () => Effect.succeed(null),
				copyAttachments: (_bindingId, message) =>
					Effect.succeed(
						message.attachments.map((att, idx) => ({
							attachmentId: att.id ?? `att_${idx}`,
							kind: att.kind ?? "voice",
							mimeType: att.mimeType ?? "audio/ogg",
							...(att.name !== undefined ? { name: att.name } : {}),
							bytes: att.size ?? 1024,
							r2Key: `att/acct_voice_test/${att.id ?? idx}`,
							sha256: hexEncode(sha256(utf8.encode(att.id ?? String(idx)))),
							transcript: { pending: true as const },
						})),
					),
			});
			const binding = makeBindingRecord("telegram", { bindingId: "bind_tg_voice" });
			yield* gw.registerBinding(
				{
					bindingId: binding.bindingId,
					platform: "telegram",
					runtime: "gateway",
					generation: 1,
					credentials: binding.credentials,
				},
				(b) => Effect.succeed(makeCarrierTestDouble(b).adapter),
			);
			const link = yield* gw.contacts.issueLinkCode({
				bindingId: binding.bindingId,
				requestId: "r-voice-owner",
				principalId: "p_voice_owner_1",
			});
			yield* gw.contacts.claimLinkCode({
				bindingId: binding.bindingId,
				userId: "voice_u1",
				code: link.code,
				direct: true,
				bot: false,
			});

			const emitVoiceOffer = (msgId: string, attId: string) =>
				Effect.gen(function* () {
					const burst = yield* gw.delivery.receive(binding.bindingId, {
						kind: "message",
						platform: "telegram",
						platformMessageId: msgId,
						conversationId: "telegram:voice_owner",
						channelId: "telegram:voice_owner",
						userId: "voice_u1",
						bot: false,
						direct: true,
						addressed: true,
						text: "",
						attachments: [
							{
								id: attId,
								kind: "voice",
								mimeType: "audio/ogg",
								name: "memo.ogg",
								size: 1024,
								fetchMetadata: { voice: "true" },
							},
						],
						receivedAt: clock.nowMs,
					});
					expect(burst.kind).toBe("burst");
					clock.advance(COLLECT_QUIET_MS + 10);
					const bytesList: Uint8Array<ArrayBuffer>[] = [];
					if (burst.kind === "burst") {
						yield* gw.delivery.offerBurst(burst.burstId, (_host, bytes) =>
							Effect.sync(() => {
								bytesList.push(bytes);
							}),
						);
					}
					expect(bytesList).toHaveLength(1);
					return bytesList[0] as Uint8Array<ArrayBuffer>;
				});

			const offer1 = yield* emitVoiceOffer("m_v1", "att_v1");
			const home = makeChannelHome({
				accountId: "acct_voice_test",
				resolveInboundKey: () => Effect.succeed(hpke.privateKey),
				currentEpoch: () => Effect.succeed(0),
				threadFor: () => Effect.succeed(`thr_${encodeUlidAt(1_700_100_000_010)}`),
				insertDelivery: ({ burstId }) => Effect.succeed({ submissionId: `sub_${burstId}` }),
			});

			const transcribed = yield* home
				.admitOffer(offer1)
				.pipe(
					Effect.provideService(ChannelVoiceTranscriber, (att) =>
						Effect.succeed(`Heard <script>alert(1)</script>\u202E in ${att.attachmentId}`),
					),
				);
			expect(transcribed.rendered?.envelope).toContain(
				"[voice transcript (att_v1)]: Heard &lt;script&gt;alert(1)&lt;/script&gt; in att_v1",
			);
			expect(transcribed.rendered?.envelope).not.toContain("\u202E");

			clock.advance(50);
			const offer2 = yield* emitVoiceOffer("m_v2", "att_v2");
			const degraded = yield* home.admitOffer(offer2).pipe(
				Effect.provideService(ChannelVoiceTranscriber, () =>
					Effect.fail(
						new ChannelError({
							code: "destination_unavailable",
							message: "STT offline",
						}),
					),
				),
			);
			expect(degraded.ack.state).toBe("delivered");
			expect(degraded.rendered?.envelope).toContain(
				"[attachment voice with no words made out: memo.ogg]",
			);
		}),
	);
});

test("A carrier that never answers fails a send as ambiguous and a read as unavailable once the request deadline passes, and aborts the hung request", async () => {
	const clock = makeMutableClock(1_700_000_000_000);
	const signals: AbortSignal[] = [];
	const binding = makeBindingRecord("discord", { bindingId: "bnd_discord_hung" });
	const adapter = makeChannelAdapter(binding, {
		fetch: (_input, init) => {
			if (init?.signal) signals.push(init.signal);
			return new Promise<Response>(() => undefined);
		},
	});
	const ticker = setInterval(() => clock.advance(CARRIER_REQUEST_TIMEOUT_MS), 1);
	try {
		const startedAt = clock.nowMs;
		const sent = await runWithClock(
			clock,
			Effect.result(
				adapter.perform({
					kind: "post",
					bindingId: binding.bindingId,
					generation: adapter.generation,
					conversation: "discord:5100000000000001",
					cause: "ob_hung",
					markdown: "Are you there?",
					files: [],
				}),
			),
		);
		expect(sent._tag).toBe("Failure");
		if (sent._tag === "Failure") {
			expect(sent.failure.code).toBe("ambiguous");
			expect(sent.failure.message).toContain("timed out");
		}
		expect(clock.nowMs - startedAt).toBeGreaterThanOrEqual(CARRIER_REQUEST_TIMEOUT_MS);
		const read = await runWithClock(
			clock,
			Effect.result(
				adapter.perform({
					kind: "history",
					bindingId: binding.bindingId,
					generation: adapter.generation,
					conversation: "discord:5100000000000001",
					options: { limit: 5, direction: "backward" },
					scope: "conversation",
				}),
			),
		);
		expect(read._tag).toBe("Failure");
		if (read._tag === "Failure") expect(read.failure.code).toBe("unavailable");
	} finally {
		clearInterval(ticker);
	}
	expect(signals).toHaveLength(2);
	expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test("A carrier media download that stalls before or during the body fails staging retryably at the deadline and cancels the hung transfer, while a prompt download still stages", async () => {
	const clock = makeMutableClock(1_700_000_000_000);
	const hpke = await Effect.runPromise(generateHpkeKeyPair("p256"));
	const cancelled: string[] = [];
	const interrupted: string[] = [];
	const media = await runWithClock(
		clock,
		makeChannelMedia({
			accountId: "acct_abcdefghijklmnopqrstuvwxyz",
			ticketSecret: "m".repeat(48),
			objects: makeInMemoryMediaObjectStore(),
			inboundPublicKey: () => Effect.succeed({ key: hpke.publicKey, epoch: 0 }),
			transport: {
				resolve: () => Effect.succeed([{ address: "93.184.216.34", family: 4 }]),
				fetch: ({ url }) => {
					if (url.pathname === "/no-answer.ogg")
						return Effect.callback<Response>(() =>
							Effect.sync(() => {
								interrupted.push(url.pathname);
							}),
						);
					if (url.pathname === "/stalled.ogg")
						return Effect.succeed(
							new Response(
								new ReadableStream<Uint8Array>({
									start: (controller) =>
										controller.enqueue(new Uint8Array([0x4f, 0x67, 0x67, 0x53])),
									cancel: () => {
										cancelled.push(url.pathname);
									},
								}),
								{ status: 200 },
							),
						);
					return Effect.succeed(
						new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3]), { status: 200 }),
					);
				},
			},
		}),
	);
	const stage = (path: string) =>
		runWithClock(
			clock,
			Effect.result(
				media.stageInbound({
					bindingPlatform: "slack",
					credentials: { botToken: "xoxb-secret" },
					attachments: [{ kind: "voice", url: `https://files.slack.com${path}` }],
				}),
			),
		);
	const ticker = setInterval(() => clock.advance(CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS / 4), 1);
	try {
		for (const path of ["/stalled.ogg", "/no-answer.ogg"]) {
			const startedAt = clock.nowMs;
			const staged = await stage(path);
			expect(staged._tag).toBe("Failure");
			if (staged._tag === "Failure") {
				expect(staged.failure.code).toBe("carrier_transport");
				expect(staged.failure.message).toContain("timed out");
			}
			expect(clock.nowMs - startedAt).toBeGreaterThanOrEqual(CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS);
		}
		const prompt = await stage("/memo.ogg");
		expect(prompt._tag).toBe("Success");
		if (prompt._tag === "Success") expect(prompt.success[0]?.mimeType).toBe("audio/ogg");
	} finally {
		clearInterval(ticker);
	}
	expect(cancelled).toEqual(["/stalled.ogg"]);
	expect(interrupted).toEqual(["/no-answer.ogg"]);
});
