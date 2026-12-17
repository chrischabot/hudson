import { constantTimeEqual, toOwnedBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	BindingRecord,
	CarrierAcceptance,
	CarrierPacket,
	ChannelAdapterService,
	GatewayAttachment,
} from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import {
	channelProfile,
	formatCarrierMessage,
	formatTelegramMarkdownV2,
	renderCardCopiesPlainText,
} from "../profiles.ts";
import {
	CARRIER_REQUEST_TIMEOUT_MS,
	CARRIER_UPLOAD_TIMEOUT_MS,
	type CarrierFetch,
	carrierHttpRequest,
	defaultFetch,
	type HttpCarrierAdapterOptions,
	type ResolvedCarrierMedia,
} from "./http.ts";
import {
	adapterOwnerAllowListBinders,
	asArr,
	asNum,
	asObj,
	asStr,
	assertTransportMatchesRuntime,
	bindingOwnerAllowLists,
	checkBindingGenerationForHttp,
	decodeUtf8Body,
	EMPTY_OWNER_ALLOW_LIST,
	headerValue,
	parseJsonBody,
	parseOwnerAllowListCredential,
	utf8Encoder,
	validateCardButtonsForPlatform,
} from "./shared.ts";

function receiveTelegramPacket(
	binding: BindingRecord,
	packet: CarrierPacket,
	state: {
		ownerAllowList?: () => ReadonlySet<string>;
		onOwnerHit: () => void;
		onStrangerReduced: () => void;
	},
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		if (binding.runtime === "gateway" || packet.transport === "webhook") {
			const expected = binding.credentials.webhookSecret;
			const got = headerValue(packet.headers, "x-telegram-bot-api-secret-token");
			if (
				!expected ||
				!got ||
				!constantTimeEqual(utf8Encoder.encode(expected), utf8Encoder.encode(got))
			) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid Telegram webhook secret token",
						platform: "telegram",
						statusCode: 401,
					}),
				);
			}
		}
		const text = yield* decodeUtf8Body("telegram", packet.body);
		const payload = yield* parseJsonBody("telegram", text);
		const callback = asObj(payload.callback_query);
		const msg = asObj(payload.message) ?? asObj(payload.edited_message);
		const botUsername = (binding.credentials.botUsername ?? "hudson_bot").toLowerCase();

		if (callback) {
			const from = asObj(callback.from);
			const userId = from?.id !== undefined ? String(from.id) : null;
			const cbMsg = asObj(callback.message);
			const chat = asObj(cbMsg?.chat);
			const chatId = chat?.id !== undefined ? String(chat.id) : "";
			const messageId = cbMsg?.message_id !== undefined ? String(cbMsg.message_id) : "";
			const data = asStr(callback.data) ?? "";
			const direct = chat?.type === "private";
			const conversationId = `telegram:${chatId}`;
			const allow = state.ownerAllowList?.();
			const isAllowlistedOwner = Boolean(allow && userId && allow.has(userId));
			// invariant(AD-32): drop non-owner/stranger Telegram callbacks before card processing so nothing leaks
			if (!isAllowlistedOwner) {
				state.onStrangerReduced();
				return { kind: "ignored" as const, reason: "telegram_stranger_callback_dropped" };
			}
			state.onOwnerHit();
			return {
				kind: "messages" as const,
				messages: [
					{
						kind: "action",
						platform: "telegram",
						platformMessageId: asStr(callback.id) ?? `cb:${messageId}`,
						conversationId,
						channelId: conversationId,
						userId,
						displayName: asStr(from?.first_name),
						bot: Boolean(from?.is_bot),
						direct,
						addressed: true,
						text: data,
						attachments: [],
						actionMessageId: messageId,
						receivedAt: packet.receivedAt,
					},
				],
			};
		}

		if (!msg) {
			return { kind: "ignored" as const, reason: "non_message_telegram_update" };
		}
		const from = asObj(msg.from);
		const chat = asObj(msg.chat);
		const userId = from?.id !== undefined ? String(from.id) : null;
		const chatId = chat?.id !== undefined ? String(chat.id) : "";
		const direct = chat?.type === "private";
		const threadId = msg.message_thread_id !== undefined ? String(msg.message_thread_id) : "";
		const conversationId = threadId ? `telegram:${chatId}:${threadId}` : `telegram:${chatId}`;
		const rawText = asStr(msg.text) ?? asStr(msg.caption) ?? "";
		const allow = state.ownerAllowList?.();
		const isAllowlistedOwner = Boolean(allow && userId && allow.has(userId));
		if (isAllowlistedOwner) {
			state.onOwnerHit();
		} else {
			state.onStrangerReduced();
		}
		// invariant(AD-32): drop non-owner Telegram message edits before intake processing
		if (payload.edited_message && !isAllowlistedOwner) {
			return { kind: "ignored" as const, reason: "telegram_stranger_edit_dropped" };
		}

		const attachments: GatewayAttachment[] = [];
		const voice = asObj(msg.voice);
		const photo = asArr(msg.photo);
		const doc = asObj(msg.document);
		const audio = asObj(msg.audio);
		const video = asObj(msg.video);
		// invariant(AD-32): Telegram accepts at most one supported native media item per update and only for allow-listed owners
		if (isAllowlistedOwner) {
			if (voice && asStr(voice.file_id)) {
				attachments.push({
					kind: "voice",
					mimeType: asStr(voice.mime_type) ?? "audio/ogg",
					size: asNum(voice.file_size),
					fetchMetadata: { fileId: asStr(voice.file_id) ?? "", voice: "true" },
				});
			} else if (photo.length > 0) {
				const largest = asObj(photo[photo.length - 1]);
				if (largest && asStr(largest.file_id)) {
					attachments.push({
						kind: "image",
						mimeType: "image/jpeg",
						size: asNum(largest.file_size),
						fetchMetadata: { fileId: asStr(largest.file_id) ?? "" },
					});
				}
			} else if (doc && asStr(doc.file_id)) {
				attachments.push({
					kind: "file",
					name: asStr(doc.file_name),
					mimeType: asStr(doc.mime_type) ?? "application/octet-stream",
					size: asNum(doc.file_size),
					fetchMetadata: { fileId: asStr(doc.file_id) ?? "" },
				});
			} else if (audio && asStr(audio.file_id)) {
				attachments.push({
					kind: "audio",
					name: asStr(audio.file_name),
					mimeType: asStr(audio.mime_type) ?? "audio/mpeg",
					size: asNum(audio.file_size),
					fetchMetadata: { fileId: asStr(audio.file_id) ?? "" },
				});
			} else if (video && asStr(video.file_id)) {
				attachments.push({
					kind: "video",
					name: asStr(video.file_name),
					mimeType: asStr(video.mime_type) ?? "video/mp4",
					size: asNum(video.file_size),
					fetchMetadata: { fileId: asStr(video.file_id) ?? "" },
				});
			}
		}

		const replyObj = asObj(msg.reply_to_message);
		const replyTo =
			replyObj && replyObj.message_id !== undefined
				? {
						platformMessageId: String(replyObj.message_id),
						excerpt: asStr(replyObj.text) ?? asStr(replyObj.caption) ?? "",
						authorId:
							asObj(replyObj.from)?.id !== undefined ? String(asObj(replyObj.from)?.id) : undefined,
					}
				: undefined;
		const forwardOrigin = asObj(msg.forward_origin);
		const forwarded = forwardOrigin
			? [
					{
						author:
							asStr(asObj(forwardOrigin.sender_user)?.first_name) ??
							asStr(forwardOrigin.sender_user_name),
						excerpt: rawText,
						at: asNum(forwardOrigin.date),
					},
				]
			: undefined;
		const mentioned =
			direct || rawText.toLowerCase().includes(`@${botUsername}`) || rawText.startsWith("/");
		const isCommand = rawText.trimStart().startsWith("/");

		return {
			kind: "messages" as const,
			messages: [
				{
					kind: payload.edited_message ? "edit" : isCommand ? "command" : "message",
					platform: "telegram",
					platformMessageId: String(msg.message_id ?? payload.update_id ?? "0"),
					conversationId,
					channelId: `telegram:${chatId}`,
					userId,
					displayName: asStr(from?.first_name),
					bot: Boolean(from?.is_bot),
					direct,
					addressed: mentioned,
					text: rawText,
					attachments,
					...(replyTo ? { replyTo } : {}),
					...(forwarded ? { forwarded } : {}),
					receivedAt: packet.receivedAt,
				},
			],
		};
	});
}

function parseTelegramConversation(conversation: string): {
	readonly chatId: string;
	readonly messageThreadId?: number;
} {
	const stripped = conversation.startsWith("telegram:") ? conversation.slice(9) : conversation;
	const parts = stripped.split(":");
	const chatId = parts[0] ?? stripped;
	const threadNum = parts[1] ? Number(parts[1]) : Number.NaN;
	return {
		chatId,
		...(Number.isSafeInteger(threadNum) ? { messageThreadId: threadNum } : {}),
	};
}

function telegramInlineKeyboard(
	buttons: readonly { readonly label: string; readonly value: string }[],
	linkButton?: { readonly label: string; readonly url: string },
): { readonly inline_keyboard: readonly (readonly Record<string, string>[])[] } {
	const rows: Record<string, string>[][] = [];
	if (buttons.length > 0) {
		rows.push(buttons.map((b) => ({ text: b.label, callback_data: b.value })));
	}
	if (linkButton) {
		rows.push([{ text: linkButton.label, url: linkButton.url }]);
	}
	return { inline_keyboard: rows };
}

export function answerTelegramCallbackQuery(params: {
	readonly botToken: string;
	readonly callbackQueryId: string;
	readonly text?: string;
	readonly showAlert?: boolean;
	readonly fetch?: CarrierFetch;
	readonly apiBaseUrl?: string;
}): Effect.Effect<void, CarrierFailure> {
	const base = (params.apiBaseUrl ?? "https://api.telegram.org").replace(/\/$/u, "");
	return carrierHttpRequest({
		platform: "telegram",
		fetchImpl: params.fetch ?? defaultFetch(),
		url: `${base}/bot${params.botToken}/answerCallbackQuery`,
		init: {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				callback_query_id: params.callbackQueryId,
				...(params.text !== undefined ? { text: params.text } : {}),
				...(params.showAlert !== undefined ? { show_alert: params.showAlert } : {}),
			}),
		},
		mutating: false,
	}).pipe(Effect.asVoid);
}

export function resolveTelegramMediaUrl(params: {
	readonly botToken: string;
	readonly fileId: string;
	readonly fetch?: CarrierFetch;
	readonly apiBaseUrl?: string;
}): Effect.Effect<ResolvedCarrierMedia, CarrierFailure> {
	const base = (params.apiBaseUrl ?? "https://api.telegram.org").replace(/\/$/u, "");
	return carrierHttpRequest({
		platform: "telegram",
		fetchImpl: params.fetch ?? defaultFetch(),
		url: `${base}/bot${params.botToken}/getFile?file_id=${encodeURIComponent(params.fileId)}`,
		init: { method: "GET" },
		mutating: false,
	}).pipe(
		Effect.flatMap(({ json }) => {
			const filePath = asStr(asObj(json.result)?.file_path);
			if (json.ok === false || !filePath) {
				return Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: asStr(json.description) ?? "Telegram getFile returned no file_path",
						platform: "telegram",
					}),
				);
			}
			const cleanedPath = filePath.replace(/^\/+/u, "");
			return Effect.succeed({
				url: `${base}/file/bot${params.botToken}/${cleanedPath}`,
			});
		}),
	);
}

export function pollTelegramUpdates(params: {
	readonly binding: BindingRecord;
	readonly offset?: number;
	readonly timeoutSec?: number;
	readonly limit?: number;
	readonly fetch?: CarrierFetch;
	readonly apiBaseUrl?: string;
}): Effect.Effect<
	{ readonly packets: readonly CarrierPacket[]; readonly nextOffset: number | undefined },
	CarrierFailure
> {
	const botToken = params.binding.credentials.botToken ?? "";
	if (!botToken) {
		return Effect.fail(
			new CarrierFailure({
				code: "rejected",
				message: "Telegram binding missing botToken",
				platform: "telegram",
			}),
		);
	}
	const base = (params.apiBaseUrl ?? "https://api.telegram.org").replace(/\/$/u, "");
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const { json } = yield* carrierHttpRequest({
			platform: "telegram",
			fetchImpl: params.fetch ?? defaultFetch(),
			url: `${base}/bot${botToken}/getUpdates`,
			init: {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...(params.offset !== undefined ? { offset: params.offset } : {}),
					...(params.timeoutSec !== undefined ? { timeout: params.timeoutSec } : {}),
					...(params.limit !== undefined ? { limit: params.limit } : {}),
				}),
			},
			mutating: false,
			timeoutMs: (params.timeoutSec ?? 0) * 1_000 + CARRIER_REQUEST_TIMEOUT_MS,
		});
		if (json.ok === false) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "rejected",
					message: asStr(json.description) ?? "Telegram getUpdates failed",
					platform: "telegram",
				}),
			);
		}
		const updates = asArr(json.result);
		const packets: CarrierPacket[] = [];
		let maxUpdateId: number | undefined;
		for (const item of updates) {
			const obj = asObj(item);
			if (!obj) continue;
			const uid = asNum(obj.update_id);
			if (uid !== undefined && (maxUpdateId === undefined || uid > maxUpdateId)) {
				maxUpdateId = uid;
			}
			packets.push({
				bindingId: params.binding.bindingId,
				generation: params.binding.generation,
				method: "EVENT",
				url: `${base}/bot/getUpdates`,
				headers: { "content-type": "application/json" },
				body: toOwnedBytes(utf8Encoder.encode(JSON.stringify(obj))),
				receivedAt: now,
				transport: "polling",
			});
		}
		return {
			packets,
			nextOffset: maxUpdateId !== undefined ? maxUpdateId + 1 : params.offset,
		};
	});
}

export function makeTelegramAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("telegram");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://api.telegram.org").replace(/\/$/u, "");
	const token = binding.credentials.botToken ?? "";

	const callTelegram = (
		method: string,
		body: Record<string, unknown> | FormData,
		causeId?: string,
	) =>
		carrierHttpRequest({
			platform: "telegram",
			fetchImpl,
			url: `${base}/bot${token}/${method}`,
			init:
				body instanceof FormData
					? { method: "POST", body }
					: {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify(body),
						},
			mutating: true,
			...(body instanceof FormData ? { timeoutMs: CARRIER_UPLOAD_TIMEOUT_MS } : {}),
			...(causeId ? { causeId } : {}),
		}).pipe(
			Effect.flatMap(({ json }) => {
				// external(https://core.telegram.org/bots/api#editmessagetext): an edit replayed onto identical text answers 400 "message is not modified", which means the edit already landed
				if (
					json.ok === false &&
					method === "editMessageText" &&
					/message is not modified/iu.test(asStr(json.description) ?? "")
				)
					return Effect.succeed(asObj(json.result) ?? {});
				if (json.ok === false) {
					const errCode = asNum(json.error_code);
					const retryAfter = asNum(asObj(json.parameters)?.retry_after);
					return Effect.fail(
						new CarrierFailure({
							code:
								errCode === 429
									? "throttled"
									: errCode && errCode >= 500
										? "unavailable"
										: "rejected",
							message: asStr(json.description) ?? `Telegram ${method} returned ok=false`,
							platform: "telegram",
							...(errCode !== undefined ? { statusCode: errCode } : {}),
							...(retryAfter !== undefined ? { retryAfterMs: Math.ceil(retryAfter * 1_000) } : {}),
							...(causeId ? { causeId } : {}),
						}),
					);
				}
				return Effect.succeed(asObj(json.result) ?? {});
			}),
		);

	const explicitCredAllowList = parseOwnerAllowListCredential(binding.credentials.ownerAllowList);
	let derivedAllowList = bindingOwnerAllowLists.get(binding);
	const resolveOwnerAllowList = (): ReadonlySet<string> => {
		if (options?.ownerAllowList) return options.ownerAllowList();
		if (explicitCredAllowList) return explicitCredAllowList;
		return derivedAllowList?.() ?? EMPTY_OWNER_ALLOW_LIST;
	};

	const adapter: ChannelAdapterService = {
		platform: "telegram",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() =>
					receiveTelegramPacket(binding, packet, {
						ownerAllowList: resolveOwnerAllowList,
						onOwnerHit: () => {},
						onStrangerReduced: () => {},
					}),
				),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM":
						return { kind: "room", room: `telegram:${operation.userId}` } as const;
					case "history":
					case "template":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `Telegram does not support ${operation.kind}`,
								platform: "telegram",
							}),
						);
					case "edit": {
						const { chatId } = parseTelegramConversation(operation.conversation);
						const formatted = formatCarrierMessage("telegram", operation.markdown);
						const text = formatted[0] ?? operation.markdown;
						yield* callTelegram(
							"editMessageText",
							{
								chat_id: chatId,
								message_id: Number(operation.id) || operation.id,
								text,
								parse_mode: "MarkdownV2",
								...(operation.stripButtons ? { reply_markup: { inline_keyboard: [] } } : {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
					case "cards": {
						yield* validateCardButtonsForPlatform("telegram", operation.copies);
						const { chatId, messageThreadId } = parseTelegramConversation(operation.conversation);
						const plain = renderCardCopiesPlainText(operation.copies, operation.notice);
						const text = formatCarrierMessage("telegram", plain)[0] ?? plain;
						const buttons =
							text === formatTelegramMarkdownV2(plain)
								? operation.copies.flatMap((c) => (c.outcome ? [] : c.buttons))
								: [];
						const linkButton = operation.copies.find((c) => c.linkButton)?.linkButton;
						const replyMarkup = telegramInlineKeyboard(buttons, linkButton);
						if (operation.messageId) {
							yield* callTelegram(
								"editMessageText",
								{
									chat_id: chatId,
									message_id: Number(operation.messageId) || operation.messageId,
									text,
									parse_mode: "MarkdownV2",
									reply_markup: replyMarkup,
								},
								operation.cause,
							);
							return { kind: "sent", ids: [operation.messageId] } as const;
						}
						const res = yield* callTelegram(
							"sendMessage",
							{
								chat_id: chatId,
								...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
								text,
								parse_mode: "MarkdownV2",
								reply_markup: replyMarkup,
							},
							operation.cause,
						);
						return { kind: "sent", ids: [String(res.message_id ?? "")] } as const;
					}
					case "card": {
						yield* validateCardButtonsForPlatform("telegram", [operation.copy]);
						const { chatId, messageThreadId } = parseTelegramConversation(operation.conversation);
						const plain = renderCardCopiesPlainText([operation.copy], operation.notice);
						const text = formatCarrierMessage("telegram", plain)[0] ?? plain;
						const buttons =
							operation.copy.outcome || text !== formatTelegramMarkdownV2(plain)
								? []
								: operation.copy.buttons;
						const res = yield* callTelegram(
							"sendMessage",
							{
								chat_id: chatId,
								...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
								text,
								parse_mode: "MarkdownV2",
								reply_markup: telegramInlineKeyboard(buttons, operation.copy.linkButton),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [String(res.message_id ?? "")] } as const;
					}
					case "post": {
						const { chatId, messageThreadId } = parseTelegramConversation(operation.conversation);
						const ids: string[] = [];
						for (const file of operation.files) {
							const isPhoto = file.mimeType.startsWith("image/");
							const method = isPhoto ? "sendPhoto" : "sendDocument";
							const form = new FormData();
							form.set("chat_id", chatId);
							if (messageThreadId !== undefined) {
								form.set("message_thread_id", String(messageThreadId));
							}
							const blob = new Blob([file.data ?? new Uint8Array(0)], { type: file.mimeType });
							form.set(isPhoto ? "photo" : "document", blob, file.filename);
							const res = yield* callTelegram(method, form, operation.cause);
							if (res.message_id !== undefined) ids.push(String(res.message_id));
						}
						if (operation.markdown.length > 0 || ids.length === 0) {
							const parts = formatCarrierMessage("telegram", operation.markdown);
							const chunks = parts.length > 0 ? parts : [operation.markdown];
							for (let i = 0; i < chunks.length; i++) {
								const isLast = i === chunks.length - 1;
								const res = yield* callTelegram(
									"sendMessage",
									{
										chat_id: chatId,
										...(messageThreadId !== undefined
											? { message_thread_id: messageThreadId }
											: {}),
										text: chunks[i] ?? "",
										parse_mode: "MarkdownV2",
										...(i === 0 && operation.replyTo
											? { reply_to_message_id: Number(operation.replyTo) || operation.replyTo }
											: {}),
										...(isLast && operation.buttons?.length
											? { reply_markup: telegramInlineKeyboard(operation.buttons) }
											: {}),
									},
									operation.cause,
								);
								if (res.message_id !== undefined) ids.push(String(res.message_id));
							}
						}
						return { kind: "sent", ids } as const;
					}
					case "open": {
						const { chatId, messageThreadId } = parseTelegramConversation(operation.conversation);
						const text =
							formatCarrierMessage("telegram", operation.placeholder)[0] ?? operation.placeholder;
						const res = yield* callTelegram(
							"sendMessage",
							{
								chat_id: chatId,
								...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
								text,
								parse_mode: "MarkdownV2",
								...(operation.replyTo
									? { reply_to_message_id: Number(operation.replyTo) || operation.replyTo }
									: {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [String(res.message_id ?? "")] } as const;
					}
					case "delta":
					case "close": {
						const { chatId } = parseTelegramConversation(operation.conversation);
						const text =
							formatCarrierMessage("telegram", operation.body.text)[0] ?? operation.body.text;
						yield* callTelegram(
							"editMessageText",
							{
								chat_id: chatId,
								message_id: Number(operation.id) || operation.id,
								text,
								parse_mode: "MarkdownV2",
								...(operation.kind === "close" && operation.buttons?.length
									? { reply_markup: telegramInlineKeyboard(operation.buttons) }
									: {}),
							},
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
				}
			}),
		reconcile: (reservation) =>
			checkBindingGenerationForHttp(binding, reservation.bindingId, reservation.generation).pipe(
				Effect.as({ kind: "unknown", reason: "telegram_lacks_history_api" } as const),
			),
	};
	if (!options?.ownerAllowList && !explicitCredAllowList) {
		adapterOwnerAllowListBinders.set(adapter, (resolve) => {
			derivedAllowList = resolve;
		});
	}
	return adapter;
}
