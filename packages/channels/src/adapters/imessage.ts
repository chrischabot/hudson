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
import {
	carrierHttpRequest,
	defaultFetch,
	type HttpCarrierAdapterOptions,
	type LocalMacMessagesTransport,
} from "./http.ts";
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
	verifyHmacHex,
} from "./shared.ts";

function receiveIMessagePacket(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		if (binding.runtime === "gateway") {
			const secret = binding.credentials.signingSecret ?? "";
			const sig = headerValue(packet.headers, "x-linq-signature") ?? "";
			const hex = sig.startsWith("sha256=") ? sig.slice(7) : sig;
			if (!verifyHmacHex(secret, packet.body, hex)) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid hosted Linq iMessage webhook signature",
						platform: "imessage",
						statusCode: 401,
					}),
				);
			}
		}

		const text = yield* decodeUtf8Body("imessage", packet.body);
		const payload = yield* parseJsonBody("imessage", text);
		const guid = asStr(payload.guid) ?? asStr(payload.id);
		const sender = asStr(payload.sender) ?? asStr(payload.handle) ?? null;
		const chatGuid = asStr(payload.chatGuid) ?? asStr(payload.conversationId);
		if (!guid || !chatGuid) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "invalid_packet",
					message: "iMessage packet missing trusted GUID or chatGuid",
					platform: "imessage",
					statusCode: 400,
				}),
			);
		}
		if (
			(binding.runtime === "listener" || binding.runtime === "local") &&
			payload.senderVerified !== true
		) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "invalid_signature",
					message: "Local Mac Messages event lacks verified sender state",
					platform: "imessage",
					statusCode: 401,
				}),
			);
		}
		const isGroup = Boolean(payload.isGroup) || chatGuid.includes(";+;");
		const msgText = asStr(payload.text) ?? "";
		const replyGuid = asStr(payload.replyToGuid);
		const attachments = asArr(payload.attachments).flatMap((entry): GatewayAttachment[] => {
			const a = asObj(entry);
			if (!a) return [];
			return [
				{
					id: asStr(a.guid),
					name: asStr(a.filename),
					mimeType: asStr(a.mimeType),
					size: asNum(a.size),
					...(asStr(a.url) ? { url: asStr(a.url) } : {}),
				},
			];
		});
		return {
			kind: "messages" as const,
			messages: [
				{
					kind: msgText.trimStart().startsWith("/") ? "command" : "message",
					platform: "imessage",
					platformMessageId: guid,
					conversationId: `imessage:${chatGuid}`,
					channelId: `imessage:${chatGuid}`,
					userId: sender,
					displayName: asStr(payload.displayName),
					bot: Boolean(payload.isFromMe),
					direct: !isGroup,
					addressed: !isGroup || Boolean(payload.mentioned),
					text: msgText,
					attachments,
					...(replyGuid ? { replyTo: { platformMessageId: replyGuid, excerpt: "" } } : {}),
					receivedAt: packet.receivedAt,
				},
			],
		};
	});
}

function parseIMessageChatId(conversation: string): string {
	return conversation.startsWith("imessage:") ? conversation.slice(9) : conversation;
}

export function makeIMessageAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("imessage");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://api.linqapp.com/v1").replace(/\/$/u, "");
	const apiKey = binding.credentials.apiKey ?? "";
	const useLocalMac = binding.runtime === "listener" || binding.runtime === "local";

	const fetchLinqHistory = (conversation: string, limit: number, cursor?: string) =>
		Effect.gen(function* () {
			const chatId = parseIMessageChatId(conversation);
			const qs = new URLSearchParams({ limit: String(limit) });
			if (cursor) qs.set("cursor", cursor);
			const { json } = yield* carrierHttpRequest({
				platform: "imessage",
				fetchImpl,
				url: `${base}/chats/${encodeURIComponent(chatId)}/messages?${qs.toString()}`,
				init: {
					method: "GET",
					headers: { authorization: `Bearer ${apiKey}` },
				},
				mutating: false,
			});
			const list = asArr(json.messages ?? json.data);
			const messages: HistoryMessage[] = list.flatMap((entry) => {
				const m = asObj(entry);
				if (!m) return [];
				const id = asStr(m.id) ?? asStr(m.guid) ?? "";
				const authorId = asStr(m.sender) ?? asStr(m.handle) ?? "";
				const atRaw =
					asNum(m.at) ?? (asStr(m.createdAt) ? Date.parse(asStr(m.createdAt) ?? "") : 0);
				return [
					{
						id,
						threadId: conversation,
						channelId: conversation,
						authorId,
						author: asStr(m.displayName) ?? authorId,
						text: asStr(m.text) ?? "",
						at: Number.isFinite(atRaw) ? atRaw : 0,
						isMe: Boolean(m.isFromMe ?? m.isMe),
					},
				];
			});
			const nextCursor = asStr(json.nextCursor);
			return { messages, ...(nextCursor ? { nextCursor } : {}) };
		});

	return {
		platform: "imessage",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() => receiveIMessagePacket(binding, packet)),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM": {
						if (useLocalMac && options?.localMacTransport?.openDM) {
							const room = yield* options.localMacTransport.openDM(operation.userId);
							return { kind: "room", room } as const;
						}
						return { kind: "room", room: `imessage:${operation.userId}` } as const;
					}
					case "edit":
					case "template":
					case "open":
					case "delta":
					case "close":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `iMessage does not support ${operation.kind}`,
								platform: "imessage",
							}),
						);
					case "history": {
						if (useLocalMac) {
							if (!options?.localMacTransport?.history) {
								return yield* Effect.fail(
									new CarrierFailure({
										code: "unavailable",
										message: "Local Mac Messages history transport not configured",
										platform: "imessage",
									}),
								);
							}
							const hist = yield* options.localMacTransport.history({
								conversation: operation.conversation,
								limit: operation.options.limit,
								...(operation.options.cursor ? { cursor: operation.options.cursor } : {}),
							});
							return { kind: "history", ...hist } as const;
						}
						const hist = yield* fetchLinqHistory(
							operation.conversation,
							operation.options.limit,
							operation.options.cursor,
						);
						return { kind: "history", ...hist } as const;
					}
					case "post":
					case "cards":
					case "card": {
						const text =
							operation.kind === "post"
								? (formatCarrierMessage("imessage", operation.markdown)[0] ?? operation.markdown)
								: renderCardCopiesPlainText(
										operation.kind === "cards" ? operation.copies : [operation.copy],
										operation.notice,
									);
						const files = operation.kind === "post" ? operation.files : [];
						if (useLocalMac) {
							if (!options?.localMacTransport) {
								return yield* Effect.fail(
									new CarrierFailure({
										code: "unavailable",
										message: "Local Mac Messages transport not configured",
										platform: "imessage",
									}),
								);
							}
							const ids = yield* options.localMacTransport.send({
								conversation: operation.conversation,
								cause: operation.cause,
								text,
								files,
							});
							return { kind: "sent", ids } as const;
						}
						const chatId = parseIMessageChatId(operation.conversation);
						const { json } = yield* carrierHttpRequest({
							platform: "imessage",
							fetchImpl,
							url: `${base}/chats/${encodeURIComponent(chatId)}/messages`,
							init: {
								method: "POST",
								headers: {
									authorization: `Bearer ${apiKey}`,
									"content-type": "application/json",
								},
								body: JSON.stringify({
									text,
									...(files.length > 0
										? {
												files: files.map((f) => ({
													filename: f.filename,
													mimeType: f.mimeType,
													bytes: f.bytes,
													sha256: f.sha256,
												})),
											}
										: {}),
								}),
							},
							mutating: true,
							causeId: operation.cause,
						});
						const id = asStr(json.id) ?? asStr(json.guid) ?? "";
						return { kind: "sent", ids: id ? [id] : [] } as const;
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
				const mac: Partial<LocalMacMessagesTransport> | undefined = useLocalMac
					? (options?.localMacTransport ?? {})
					: undefined;
				const { conversation, expectedText } = reservation;
				if (expectedText === undefined)
					return { kind: "unknown", reason: "no_expected_text" } as const;
				const sentText = formatCarrierMessage("imessage", expectedText)[0] ?? expectedText;
				if (mac && !mac.find && !mac.history)
					return { kind: "unknown", reason: "local_mac_history_unavailable" } as const;
				const messages = mac?.find
					? yield* mac.find({ conversation, text: sentText })
					: (yield* mac?.history
							? mac.history({ conversation, limit: 25 })
							: fetchLinqHistory(conversation, 25)).messages;
				const found = messages.filter(
					(m) =>
						m.isMe &&
						m.at >= Math.floor(reservation.sinceMs / 1_000) * 1_000 &&
						(m.text === expectedText || m.text === sentText),
				);
				if (found.length > 0) {
					return { kind: "confirmed_sent", ids: found.map((m) => m.id) } as const;
				}
				return { kind: "unknown", reason: "no_matching_imessage_history" } as const;
			}),
	};
}
