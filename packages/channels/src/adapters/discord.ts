import { constantTimeEqual, hexDecode } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type {
	BindingRecord,
	CarrierAcceptance,
	CarrierPacket,
	ChannelAdapterService,
	GatewayAttachment,
	HistoryMessage,
} from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import { channelProfile, formatCarrierMessage, renderCardCopiesPlainText } from "../profiles.ts";
import { carrierHttpRequest, defaultFetch, type HttpCarrierAdapterOptions } from "./http.ts";
import {
	asArr,
	asNum,
	asObj,
	asStr,
	assertTransportMatchesRuntime,
	checkBindingGenerationForHttp,
	decodeUtf8Body,
	headerValue,
	parseJsonBody,
	utf8Encoder,
	validateCardButtonsForPlatform,
} from "./shared.ts";

export function verifyDiscordEd25519(params: {
	readonly publicKeyHex: string;
	readonly timestamp: string;
	readonly signatureHex: string;
	readonly body: Uint8Array<ArrayBuffer>;
}): Effect.Effect<boolean, CarrierFailure> {
	if (
		!/^[0-9a-f]{64}$/iu.test(params.publicKeyHex) ||
		!/^[0-9a-f]{128}$/iu.test(params.signatureHex) ||
		!params.timestamp
	) {
		return Effect.succeed(false);
	}
	return Effect.tryPromise({
		try: async () => {
			const keyBytes = hexDecode(params.publicKeyHex);
			const sigBytes = hexDecode(params.signatureHex);
			const tsBytes = utf8Encoder.encode(params.timestamp);
			const message = new Uint8Array(tsBytes.length + params.body.length);
			message.set(tsBytes, 0);
			message.set(params.body, tsBytes.length);
			const key = await crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, [
				"verify",
			]);
			return await crypto.subtle.verify("Ed25519", key, sigBytes, message);
		},
		catch: (error) =>
			new CarrierFailure({
				code: "invalid_signature",
				message: error instanceof Error ? error.message : "Discord Ed25519 verification error",
				platform: "discord",
				statusCode: 401,
			}),
	});
}

export function parseSnowflake(id: string): bigint | undefined {
	if (!/^\d{1,22}$/u.test(id)) return undefined;
	return BigInt(id);
}

export function compareSnowflakes(left: string, right: string): -1 | 0 | 1 {
	const a = parseSnowflake(left);
	const b = parseSnowflake(right);
	if (a !== undefined && b !== undefined) {
		return a < b ? -1 : a > b ? 1 : 0;
	}
	return left < right ? -1 : left > right ? 1 : 0;
}

function receiveDiscordPacket(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		if (binding.runtime === "gateway" || packet.transport === "webhook") {
			if (
				headerValue(packet.headers, "x-discord-socket-token") !== undefined ||
				headerValue(packet.headers, "x-discord-gateway-token") !== undefined
			) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Listener token rejected on Discord gateway webhook",
						platform: "discord",
						statusCode: 403,
					}),
				);
			}
			const pubKey = binding.credentials.publicKey;
			const sig = headerValue(packet.headers, "x-signature-ed25519") ?? "";
			const ts = headerValue(packet.headers, "x-signature-timestamp") ?? "";
			if (!/^\d+$/u.test(ts) || Math.abs(packet.receivedAt - Number(ts) * 1000) > 300_000) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Stale or invalid Discord signature timestamp",
						platform: "discord",
						statusCode: 401,
					}),
				);
			}
			if (!pubKey) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Missing Discord interaction public key",
						platform: "discord",
						statusCode: 401,
					}),
				);
			}
			const verified = yield* verifyDiscordEd25519({
				publicKeyHex: pubKey,
				timestamp: ts,
				signatureHex: sig,
				body: packet.body,
			});
			if (!verified) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid Discord Ed25519 signature",
						platform: "discord",
						statusCode: 401,
					}),
				);
			}
		} else {
			const expectedToken =
				binding.credentials.socketForwardingSecret ?? binding.credentials.botToken;
			const socketToken = headerValue(packet.headers, "x-discord-socket-token");
			const gatewayToken = headerValue(packet.headers, "x-discord-gateway-token");
			if (socketToken !== undefined && gatewayToken !== undefined && socketToken !== gatewayToken) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Conflicting Discord listener forwarding tokens",
						platform: "discord",
						statusCode: 401,
					}),
				);
			}
			const gotToken = socketToken ?? gatewayToken;
			if (
				!expectedToken ||
				!gotToken ||
				!constantTimeEqual(utf8Encoder.encode(expectedToken), utf8Encoder.encode(gotToken))
			) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid or missing Discord listener forwarding secret",
						platform: "discord",
						statusCode: 401,
					}),
				);
			}
		}

		const text = yield* decodeUtf8Body("discord", packet.body);
		const payload = yield* parseJsonBody("discord", text);
		if (payload.type === 1) {
			return {
				kind: "handshake" as const,
				response: {
					status: 200,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ type: 1 }),
				},
				challengeId: "discord_ping",
			};
		}

		const eventName = asStr(payload.t);
		if (eventName) {
			const d = asObj(payload.d) ?? {};
			const author = asObj(d.author) ?? asObj(asObj(d.member)?.user);
			const id = asStr(d.id) ?? asStr(d.message_id) ?? "0";
			const rawChannel = asStr(d.channel_id) ?? "";
			const guildId = asStr(d.guild_id);
			const direct = !guildId;
			const conversationId = direct
				? `discord:@me:${rawChannel}`
				: `discord:${guildId}:${rawChannel}`;
			const kind =
				eventName === "MESSAGE_UPDATE" && d.edited_timestamp
					? "edit"
					: eventName === "MESSAGE_DELETE"
						? "delete"
						: eventName === "MESSAGE_REACTION_ADD" || eventName === "MESSAGE_REACTION_REMOVE"
							? "reaction"
							: "message";
			const emoji = asObj(d.emoji);
			const content =
				kind === "reaction"
					? `${eventName === "MESSAGE_REACTION_ADD" ? "+" : "-"}${asStr(emoji?.name) ?? ""}`
					: (asStr(d.content) ?? "");
			const appId = binding.credentials.applicationId;
			const addressed = direct || (Boolean(appId) && content.includes(`<@${appId}>`));
			const ref = asObj(d.message_reference);
			const refId = asStr(ref?.message_id);
			const attachments = asArr(d.attachments).flatMap((entry): GatewayAttachment[] => {
				const a = asObj(entry);
				if (!a || !asStr(a.url)) return [];
				return [
					{
						id: asStr(a.id),
						name: asStr(a.filename),
						mimeType: asStr(a.content_type),
						size: asNum(a.size),
						url: asStr(a.url),
					},
				];
			});
			return {
				kind: "messages" as const,
				messages: [
					{
						kind,
						platform: "discord",
						platformMessageId: id,
						conversationId,
						channelId: conversationId,
						userId: asStr(author?.id) ?? asStr(d.user_id) ?? null,
						displayName: asStr(author?.username),
						bot: Boolean(author?.bot),
						direct,
						addressed,
						text: content,
						attachments,
						...(refId ? { replyTo: { platformMessageId: refId, excerpt: "" } } : {}),
						receivedAt: packet.receivedAt,
						snowflakeOrder: parseSnowflake(id),
						rawEventType: eventName,
					},
				],
			};
		}

		const memberUser = asObj(asObj(payload.member)?.user);
		const user = asObj(payload.user) ?? memberUser;
		const interactionId = asStr(payload.id) ?? "0";
		const rawChannel = asStr(payload.channel_id) ?? "";
		const guildId = asStr(payload.guild_id);
		const direct = !guildId;
		const conversationId = direct
			? `discord:@me:${rawChannel}`
			: `discord:${guildId}:${rawChannel}`;
		const data = asObj(payload.data);
		const isComponent = payload.type === 3;
		const isCommand = payload.type === 2;
		const msg = asObj(payload.message);
		const textValue = isComponent
			? (asStr(data?.custom_id) ?? "")
			: isCommand
				? `/${asStr(data?.name) ?? ""} ${asArr(data?.options)
						.map((o) => String(asObj(o)?.value ?? ""))
						.join(" ")}`.trim()
				: "";

		return {
			kind: "messages" as const,
			messages: [
				{
					kind: isComponent ? "action" : isCommand ? "command" : "message",
					platform: "discord",
					platformMessageId: interactionId,
					conversationId,
					channelId: conversationId,
					userId: asStr(user?.id) ?? null,
					displayName: asStr(user?.username),
					bot: Boolean(user?.bot),
					direct,
					addressed: true,
					text: textValue,
					attachments: [],
					...(asStr(msg?.id) ? { actionMessageId: asStr(msg?.id) } : {}),
					receivedAt: packet.receivedAt,
					snowflakeOrder: parseSnowflake(interactionId),
				},
			],
		};
	});
}

function parseDiscordChannelId(conversation: string): string {
	const parts = conversation.split(":");
	return parts[parts.length - 1] ?? conversation;
}

function discordComponents(
	buttons: readonly {
		readonly label: string;
		readonly value: string;
		readonly style?: "primary" | "secondary";
	}[],
	linkButton?: { readonly label: string; readonly url: string },
): readonly Record<string, unknown>[] {
	const rowItems: Record<string, unknown>[] = buttons.slice(0, 5).map((b) => ({
		type: 2,
		style: b.style === "primary" ? 1 : 2,
		label: b.label,
		custom_id: b.value,
	}));
	if (linkButton && rowItems.length < 5) {
		rowItems.push({ type: 2, style: 5, label: linkButton.label, url: linkButton.url });
	}
	return rowItems.length > 0 ? [{ type: 1, components: rowItems }] : [];
}

export function makeDiscordAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("discord");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://discord.com/api/v10").replace(/\/$/u, "");
	const token = binding.credentials.botToken ?? "";

	const callDiscord = (
		method: "GET" | "POST" | "PATCH",
		path: string,
		body?: Record<string, unknown>,
		causeId?: string,
	) =>
		carrierHttpRequest({
			platform: "discord",
			fetchImpl,
			url: `${base}${path}`,
			init: {
				method,
				headers: {
					authorization: `Bot ${token}`,
					...(body ? { "content-type": "application/json" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			},
			mutating: method !== "GET",
			...(causeId ? { causeId } : {}),
		});

	const fetchHistory = (conversation: string, limit: number, cursor?: string) =>
		Effect.gen(function* () {
			const channelId = parseDiscordChannelId(conversation);
			const qs = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, limit))) });
			if (cursor) qs.set("before", cursor);
			const { json } = yield* callDiscord(
				"GET",
				`/channels/${channelId}/messages?${qs.toString()}`,
			);
			const rawList = Array.isArray(json.data) ? json.data : [];
			const appId = binding.credentials.applicationId ?? "";
			const messages: HistoryMessage[] = rawList
				.flatMap((entry) => {
					const m = asObj(entry);
					if (!m) return [];
					const author = asObj(m.author);
					const id = asStr(m.id) ?? "";
					const authorId = asStr(author?.id) ?? "";
					const ts = asStr(m.timestamp);
					const at = ts ? Date.parse(ts) : 0;
					return [
						{
							id,
							threadId: conversation,
							channelId: conversation,
							authorId,
							author: asStr(author?.username) ?? authorId,
							text: asStr(m.content) ?? "",
							at: Number.isFinite(at) ? at : 0,
							isMe: Boolean(author?.bot) || (Boolean(appId) && authorId === appId),
						},
					];
				})
				.sort((a, b) => compareSnowflakes(a.id, b.id));
			return { messages };
		});

	return {
		platform: "discord",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() => receiveDiscordPacket(binding, packet)),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM": {
						const { json } = yield* callDiscord("POST", "/users/@me/channels", {
							recipient_id: operation.userId,
						});
						const chId = asStr(json.id);
						return { kind: "room", room: chId ? `discord:@me:${chId}` : null } as const;
					}
					case "history": {
						const hist = yield* fetchHistory(
							operation.conversation,
							operation.options.limit,
							operation.options.cursor,
						);
						const ordered =
							operation.options.direction === "backward"
								? [...hist.messages].reverse()
								: hist.messages;
						return { kind: "history", messages: ordered } as const;
					}
					case "template":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: "Discord does not support WhatsApp utility templates",
								platform: "discord",
							}),
						);
					case "edit": {
						const channelId = parseDiscordChannelId(operation.conversation);
						const content =
							formatCarrierMessage("discord", operation.markdown)[0] ?? operation.markdown;
						yield* callDiscord(
							"PATCH",
							`/channels/${channelId}/messages/${operation.id}`,
							{
								content,
								...(operation.stripButtons ? { components: [] } : {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
					case "cards": {
						yield* validateCardButtonsForPlatform("discord", operation.copies);
						const channelId = parseDiscordChannelId(operation.conversation);
						const plain = renderCardCopiesPlainText(operation.copies, operation.notice);
						const content = formatCarrierMessage("discord", plain)[0] ?? plain;
						const buttons = operation.copies.flatMap((c) => (c.outcome ? [] : c.buttons));
						const linkButton = operation.copies.find((c) => c.linkButton)?.linkButton;
						const components = discordComponents(buttons, linkButton);
						if (operation.messageId) {
							yield* callDiscord(
								"PATCH",
								`/channels/${channelId}/messages/${operation.messageId}`,
								{ content, components },
								operation.cause,
							);
							return { kind: "sent", ids: [operation.messageId] } as const;
						}
						const { json } = yield* callDiscord(
							"POST",
							`/channels/${channelId}/messages`,
							{ content, components },
							operation.cause,
						);
						return { kind: "sent", ids: [asStr(json.id) ?? ""] } as const;
					}
					case "card": {
						yield* validateCardButtonsForPlatform("discord", [operation.copy]);
						const channelId = parseDiscordChannelId(operation.conversation);
						const plain = renderCardCopiesPlainText([operation.copy], operation.notice);
						const content = formatCarrierMessage("discord", plain)[0] ?? plain;
						const buttons = operation.copy.outcome ? [] : operation.copy.buttons;
						const { json } = yield* callDiscord(
							"POST",
							`/channels/${channelId}/messages`,
							{ content, components: discordComponents(buttons, operation.copy.linkButton) },
							operation.cause,
						);
						return { kind: "sent", ids: [asStr(json.id) ?? ""] } as const;
					}
					case "post": {
						const channelId = parseDiscordChannelId(operation.conversation);
						const chunks = formatCarrierMessage("discord", operation.markdown);
						const parts = chunks.length > 0 ? chunks : [operation.markdown];
						const ids: string[] = [];
						for (let i = 0; i < parts.length; i++) {
							const isLast = i === parts.length - 1;
							const { json } = yield* callDiscord(
								"POST",
								`/channels/${channelId}/messages`,
								{
									content: parts[i] ?? "",
									...(i === 0 && operation.replyTo
										? { message_reference: { message_id: operation.replyTo } }
										: {}),
									...(isLast && operation.buttons?.length
										? { components: discordComponents(operation.buttons) }
										: {}),
								},
								operation.cause,
							);
							const id = asStr(json.id);
							if (id) ids.push(id);
						}
						return { kind: "sent", ids } as const;
					}
					case "open": {
						const channelId = parseDiscordChannelId(operation.conversation);
						const { json } = yield* callDiscord(
							"POST",
							`/channels/${channelId}/messages`,
							{
								content: operation.placeholder,
								...(operation.replyTo
									? { message_reference: { message_id: operation.replyTo } }
									: {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [asStr(json.id) ?? ""] } as const;
					}
					case "delta":
					case "close": {
						const channelId = parseDiscordChannelId(operation.conversation);
						const content =
							formatCarrierMessage("discord", operation.body.text)[0] ?? operation.body.text;
						yield* callDiscord(
							"PATCH",
							`/channels/${channelId}/messages/${operation.id}`,
							{
								content,
								...(operation.kind === "close" && operation.buttons?.length
									? { components: discordComponents(operation.buttons) }
									: {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
				}
			}),
		reconcile: (reservation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(
					binding,
					reservation.bindingId,
					reservation.generation,
				);
				const hist = yield* fetchHistory(reservation.conversation, 25);
				const found = hist.messages.filter(
					(m) =>
						m.isMe &&
						m.at >= Math.floor(reservation.sinceMs / 1_000) * 1_000 &&
						reservation.expectedText !== undefined &&
						m.text === reservation.expectedText,
				);
				if (found.length > 0) {
					return { kind: "confirmed_sent", ids: found.map((m) => m.id) } as const;
				}
				return { kind: "unknown", reason: "no_matching_discord_history_message" } as const;
			}),
	};
}
