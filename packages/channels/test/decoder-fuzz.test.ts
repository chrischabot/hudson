import { describe, expect, test } from "bun:test";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import {
	type BindingRecord,
	CarrierFailure,
	type CarrierPacket,
	type ChannelPlatform,
	channelProfile,
	decodeChannelOfferControl,
	extractLinkCodeFromMessage,
	makeDiscordAdapter,
	makeGitHubAdapter,
	makeSlackAdapter,
	makeTelegramAdapter,
	makeWhatsAppAdapter,
	parseChannelCardReplyResult,
	parseOwnerChannelCommand,
	parseSnowflake,
	readChannelOffer,
	verifyDiscordEd25519,
} from "../src/index.ts";

function assertPrototypeClean(): void {
	expect(Object.prototype).not.toHaveProperty("polluted");
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

function makeBinding(platform: ChannelPlatform): BindingRecord {
	return {
		bindingId: `bnd_${platform}_fuzz`,
		accountId: "acct_01ARZ3NDEKTSV4RRFFQ69G5FAV",
		platform,
		runtime: "gateway",
		status: "active",
		generation: 1,
		strangerPolicy: "ignore",
		profile: channelProfile(platform),
		credentialsSealed: new Uint8Array(0),
		credentials: {
			botToken: "tok_fuzz",
			webhookSecret: "sec_fuzz",
			signingSecret: "sec_fuzz",
			publicKey: "0".repeat(64),
			appSecret: "sec_fuzz",
			accessToken: "tok_fuzz",
			phoneNumberId: "123456",
		},
		linkAddress: null,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
	};
}

const protoPoisonJsonArb: fc.Arbitrary<unknown> = fc
	.oneof(
		fc.jsonValue({ maxDepth: 4 }),
		fc.constant('{"__proto__":{"polluted":true}}'),
		fc.constant('{"constructor":{"prototype":{"polluted":true}}}'),
	)
	.map((v) => {
		if (typeof v === "string" && v.startsWith("{")) {
			try {
				return JSON.parse(v);
			} catch {
				return v;
			}
		}
		return v;
	});

describe("TEST-09 channels parser & inbound webhook property fuzzing", () => {
	test("fuzzes owner commands, offer controls, link extraction, card reply classification, and snowflakes", () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 256 }),
				fc.boolean(),
				fc.boolean(),
				fc.constantFrom("message" as const, "command" as const, "action" as const, "edit" as const),
				(text, bot, direct, kind) => {
					const parsedCmd = parseOwnerChannelCommand(text);
					if (parsedCmd !== undefined) {
						expect(["stop", "halt", "project", "access"]).toContain(parsedCmd.command.kind);
					}

					const code = extractLinkCodeFromMessage({
						kind,
						platform: "telegram",
						platformMessageId: "1",
						conversationId: "c1",
						channelId: "ch1",
						userId: "u1",
						bot,
						direct,
						addressed: true,
						text,
						attachments: [],
						receivedAt: 1_700_000_000_000,
					});
					if (code !== undefined) {
						expect(bot).toBe(false);
						expect(direct).toBe(true);
						expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/u);
					}

					try {
						const decoded = decodeChannelOfferControl({ t: "ch.in", offer: text });
						expect(decoded).toBeInstanceOf(Uint8Array);
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
					}

					const snowflake = parseSnowflake(text);
					if (snowflake !== undefined) {
						expect(typeof snowflake).toBe("bigint");
					}

					assertPrototypeClean();
				},
			),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(
				fc.string({ maxLength: 32 }),
				fc.float({ noNaN: false, noDefaultInfinity: false }),
				(choice, confidence) => {
					const parsed = parseChannelCardReplyResult({
						transport: "typed_decisions",
						chunks: 1,
						answers: [
							{ type: "choice", name: "intent", choice, confidence: 1, probabilities: [] },
							{ type: "predicate", name: "unambiguous", probability: confidence },
						],
					});
					expect(["allow", "deny", "always", "other"]).toContain(parsed.command);
					expect(typeof parsed.confidence).toBe("number");
				},
			),
			{ numRuns: 200 },
		);
	});

	test("fuzzes verifyDiscordEd25519 and inbound webhook receive handlers across adapters", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.string({ maxLength: 130 }),
				fc.string({ maxLength: 32 }),
				fc.string({ maxLength: 130 }),
				fc.uint8Array({ minLength: 0, maxLength: 512 }),
				async (publicKeyHex, timestamp, signatureHex, body) => {
					const exit = await Effect.runPromiseExit(
						verifyDiscordEd25519({
							publicKeyHex,
							timestamp,
							signatureHex,
							body: toOwnedBytes(body),
						}),
					);
					if (exit._tag === "Success") {
						expect(typeof exit.value).toBe("boolean");
					} else {
						const fail = exit.cause.reasons.find((r) => r._tag === "Fail");
						expect(fail?._tag === "Fail" && fail.error instanceof CarrierFailure).toBe(true);
					}
				},
			),
			{ numRuns: 150 },
		);

		const adapters = [
			makeTelegramAdapter(makeBinding("telegram")),
			makeSlackAdapter(makeBinding("slack")),
			makeDiscordAdapter(makeBinding("discord")),
			makeWhatsAppAdapter(makeBinding("whatsapp")),
			makeGitHubAdapter(makeBinding("github")),
		];

		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: adapters.length - 1 }),
				fc.constantFrom("GET" as const, "POST" as const, "EVENT" as const),
				fc.oneof(
					fc.uint8Array({ minLength: 0, maxLength: 1024 }),
					protoPoisonJsonArb.map((v) => toOwnedBytes(new TextEncoder().encode(JSON.stringify(v)))),
				),
				fc.dictionary(
					fc.constantFrom(
						"content-type",
						"x-telegram-bot-api-secret-token",
						"x-slack-signature",
						"x-slack-request-timestamp",
						"x-signature-ed25519",
						"x-signature-timestamp",
						"x-hub-signature-256",
						"x-github-event",
						"x-github-delivery",
					),
					fc.string({ maxLength: 128 }),
				),
				async (adapterIdx, method, body, headers) => {
					const adapter = adapters[adapterIdx];
					if (!adapter) return;
					const packet: CarrierPacket = {
						bindingId: adapter.bindingId,
						generation: 1,
						method,
						url: "https://hooks.example.com/channels/inbound?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=1",
						headers,
						body: toOwnedBytes(body),
						receivedAt: 1_700_000_000_000,
						transport: "webhook",
					};
					const exit = await Effect.runPromiseExit(adapter.receive(packet));
					if (exit._tag === "Failure") {
						const fail = exit.cause.reasons.find((r) => r._tag === "Fail");
						expect(fail?._tag === "Fail" && fail.error instanceof CarrierFailure).toBe(true);
					}
					const offerExit = await Effect.runPromiseExit(readChannelOffer(body));
					if (offerExit._tag === "Failure") {
						const fail = offerExit.cause.reasons.find((r) => r._tag === "Fail");
						expect(fail?._tag === "Fail" && fail.error instanceof Error).toBe(true);
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 150 },
		);
	});
});
