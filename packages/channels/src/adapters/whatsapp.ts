import { ingressRequest, metaChallenge, verifyMetaRequest } from "@hudson/events/sources";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type {
	BindingRecord,
	CarrierAcceptance,
	CarrierPacket,
	ChannelAdapterService,
	GatewayAttachment,
	GatewayMessage,
} from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import { channelProfile, formatCarrierMessage, renderCardCopiesPlainText } from "../profiles.ts";
import { buildWhatsAppUtilityTemplate } from "../whatsapp-window.ts";
import {
	type CarrierFetch,
	carrierHttpRequest,
	defaultFetch,
	type HttpCarrierAdapterOptions,
	type ResolvedCarrierMedia,
} from "./http.ts";
import {
	asArr,
	asObj,
	asStr,
	assertTransportMatchesRuntime,
	checkBindingGenerationForHttp,
	decodeUtf8Body,
	parseJsonBody,
	utf8Encoder,
	validateCardButtonsForPlatform,
} from "./shared.ts";

function receiveWhatsAppPacket(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		const req = ingressRequest(
			new Request(packet.url, { method: packet.method, headers: packet.headers }),
			packet.body,
			packet.receivedAt,
		);
		if (packet.method === "GET") {
			const verifyToken = binding.credentials.verifyToken ?? "";
			const challengeRes = metaChallenge(req, toOwnedBytes(utf8Encoder.encode(verifyToken)));
			if (!challengeRes?.ok) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "WhatsApp verification challenge failed",
						platform: "whatsapp",
						statusCode: 403,
					}),
				);
			}
			const challengeBody = yield* Effect.promise(() => challengeRes.text());
			return {
				kind: "handshake" as const,
				response: {
					status: 200,
					headers: { "content-type": "text/plain; charset=utf-8" },
					body: challengeBody,
				},
				challengeId: challengeBody,
			};
		}

		const appSecret = binding.credentials.appSecret ?? "";
		const verified = yield* Effect.promise(() =>
			verifyMetaRequest(
				req,
				toOwnedBytes(utf8Encoder.encode(appSecret)),
				new AbortController().signal,
			),
		);
		if (!verified) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "invalid_signature",
					message: "Invalid WhatsApp Cloud API HMAC-SHA256 signature",
					platform: "whatsapp",
					statusCode: 401,
				}),
			);
		}

		const text = yield* decodeUtf8Body("whatsapp", packet.body);
		const payload = yield* parseJsonBody("whatsapp", text);
		const expectedPhoneNumberId = binding.credentials.phoneNumberId;
		const messages: GatewayMessage[] = [];

		for (const entry of asArr(payload.entry)) {
			for (const change of asArr(asObj(entry)?.changes)) {
				const value = asObj(asObj(change)?.value);
				if (!value) continue;
				const metadata = asObj(value.metadata);
				const phoneNumberId = asStr(metadata?.phone_number_id);
				// invariant(AD-32): WhatsApp phone number ID fence rejects events targeting another business number
				if (expectedPhoneNumberId && phoneNumberId !== expectedPhoneNumberId) {
					return yield* Effect.fail(
						new CarrierFailure({
							code: "rejected",
							message: `WhatsApp phone_number_id ${phoneNumberId ?? "missing"} does not match binding ${expectedPhoneNumberId}`,
							platform: "whatsapp",
							statusCode: 403,
						}),
					);
				}
				const contacts = asArr(value.contacts);
				const firstContact = asObj(contacts[0]);
				const waId = asStr(firstContact?.wa_id);
				const bsuid = asStr(firstContact?.user_id) ?? asStr(firstContact?.bsuid);
				const profileName = asStr(asObj(firstContact?.profile)?.name);

				for (const item of asArr(value.messages)) {
					const m = asObj(item);
					if (!m) continue;
					const from = asStr(m.from) ?? waId ?? null;
					const aliases = [
						...new Set([from, waId, bsuid].filter((v): v is string => Boolean(v && v !== from))),
					];
					const msgType = asStr(m.type) ?? "text";
					const interactive = asObj(m.interactive);
					const buttonReply = asObj(interactive?.button_reply);
					const buttonObj = asObj(m.button);
					const isAction = Boolean(buttonReply || buttonObj);
					const bodyText = buttonReply
						? (asStr(buttonReply.id) ?? asStr(buttonReply.title) ?? "")
						: buttonObj
							? (asStr(buttonObj.payload) ?? asStr(buttonObj.text) ?? "")
							: (asStr(asObj(m.text)?.body) ??
								asStr(asObj(m.image)?.caption) ??
								asStr(asObj(m.document)?.caption) ??
								"");
					const ctx = asObj(m.context);
					const replyId = asStr(ctx?.id);
					const attachments: GatewayAttachment[] = [];
					for (const mediaField of ["image", "audio", "video", "document"] as const) {
						const media = asObj(m[mediaField]);
						if (media && asStr(media.id)) {
							attachments.push({
								kind:
									mediaField === "audio" && media.voice
										? "voice"
										: mediaField === "document"
											? "file"
											: mediaField,
								mimeType: asStr(media.mime_type),
								name: asStr(media.filename),
								fetchMetadata: {
									mediaId: asStr(media.id) ?? "",
									...(media.voice ? { voice: "true" } : {}),
								},
							});
						}
					}
					const conversationId = `whatsapp:${expectedPhoneNumberId ?? phoneNumberId ?? "0"}:${from ?? "unknown"}`;
					messages.push({
						kind: isAction
							? "action"
							: bodyText.trimStart().startsWith("/")
								? "command"
								: "message",
						platform: "whatsapp",
						platformMessageId: asStr(m.id) ?? `wamid:${packet.receivedAt}`,
						conversationId,
						channelId: conversationId,
						userId: from,
						...(aliases.length > 0 ? { userAliases: aliases } : {}),
						displayName: profileName,
						bot: false,
						direct: true,
						addressed: true,
						text: bodyText,
						attachments,
						...(replyId
							? {
									replyTo: {
										platformMessageId: replyId,
										excerpt: "",
										authorId: asStr(ctx?.from),
									},
								}
							: {}),
						...(isAction && replyId ? { actionMessageId: replyId } : {}),
						receivedAt: packet.receivedAt,
						rawEventType: msgType,
					});
				}
			}
		}

		return messages.length > 0
			? { kind: "messages" as const, messages }
			: { kind: "ignored" as const, reason: "whatsapp_status_only" };
	});
}

function parseWhatsAppConversation(
	conversation: string,
	defaultPhoneNumberId: string,
): { readonly phoneNumberId: string; readonly to: string } {
	const parts = conversation.split(":");
	if (parts[0] === "whatsapp" && parts.length >= 3) {
		return { phoneNumberId: parts[1] || defaultPhoneNumberId, to: parts.slice(2).join(":") };
	}
	return { phoneNumberId: defaultPhoneNumberId, to: conversation };
}

export function resolveWhatsAppMediaUrl(params: {
	readonly accessToken: string;
	readonly mediaId: string;
	readonly fetch?: CarrierFetch;
	readonly apiBaseUrl?: string;
}): Effect.Effect<ResolvedCarrierMedia, CarrierFailure> {
	const base = (params.apiBaseUrl ?? "https://graph.facebook.com/v21.0").replace(/\/$/u, "");
	return carrierHttpRequest({
		platform: "whatsapp",
		fetchImpl: params.fetch ?? defaultFetch(),
		url: `${base}/${encodeURIComponent(params.mediaId)}`,
		init: {
			method: "GET",
			headers: { authorization: `Bearer ${params.accessToken}` },
		},
		mutating: false,
	}).pipe(
		Effect.flatMap(({ json }) => {
			const mediaUrl = asStr(json.url);
			if (!mediaUrl) {
				return Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: "WhatsApp media lookup returned no download URL",
						platform: "whatsapp",
					}),
				);
			}
			return Effect.succeed({
				url: mediaUrl,
				headers: { authorization: `Bearer ${params.accessToken}` },
			});
		}),
	);
}

export function makeWhatsAppAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("whatsapp");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://graph.facebook.com/v21.0").replace(/\/$/u, "");
	const token = binding.credentials.accessToken ?? "";
	const defaultPhoneNumberId = binding.credentials.phoneNumberId ?? "";

	const sendWhatsApp = (phoneNumberId: string, body: Record<string, unknown>, causeId: string) =>
		carrierHttpRequest({
			platform: "whatsapp",
			fetchImpl,
			url: `${base}/${encodeURIComponent(phoneNumberId)}/messages`,
			init: {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
			},
			mutating: true,
			causeId,
		}).pipe(
			Effect.map(({ json }) => {
				const first = asObj(asArr(json.messages)[0]);
				const id = asStr(first?.id) ?? "";
				return id ? [id] : [];
			}),
		);

	return {
		platform: "whatsapp",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() => receiveWhatsAppPacket(binding, packet)),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM":
						return {
							kind: "room",
							room: `whatsapp:${defaultPhoneNumberId}:${operation.userId}`,
						} as const;
					case "edit":
					case "history":
					case "open":
					case "delta":
					case "close":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `WhatsApp Cloud API does not support ${operation.kind}`,
								platform: "whatsapp",
							}),
						);
					case "template": {
						const { phoneNumberId, to } = parseWhatsAppConversation(
							operation.conversation,
							defaultPhoneNumberId,
						);
						const tpl = buildWhatsAppUtilityTemplate({
							outboundId: operation.outboundId,
							markdown: operation.markdown,
							name: operation.name,
							language: operation.language,
						});
						const ids = yield* sendWhatsApp(
							phoneNumberId,
							{
								to,
								type: "template",
								template: {
									name: tpl.name,
									language: { code: tpl.language },
									components: tpl.components,
								},
							},
							operation.cause,
						);
						return { kind: "sent", ids } as const;
					}
					case "cards":
					case "card": {
						const copies = operation.kind === "cards" ? operation.copies : [operation.copy];
						yield* validateCardButtonsForPlatform("whatsapp", copies);
						const { phoneNumberId, to } = parseWhatsAppConversation(
							operation.conversation,
							defaultPhoneNumberId,
						);
						const plain = renderCardCopiesPlainText(copies, operation.notice);
						const buttons = copies.flatMap((c) => (c.outcome ? [] : c.buttons)).slice(0, 3);
						const bodyPayload: Record<string, unknown> =
							buttons.length > 0
								? {
										to,
										type: "interactive",
										interactive: {
											type: "button",
											body: { text: plain },
											action: {
												buttons: buttons.map((b) => ({
													type: "reply",
													reply: { id: b.value, title: b.label.slice(0, 20) },
												})),
											},
										},
									}
								: { to, type: "text", text: { body: plain } };
						const ids = yield* sendWhatsApp(phoneNumberId, bodyPayload, operation.cause);
						return { kind: "sent", ids } as const;
					}
					case "post": {
						const { phoneNumberId, to } = parseWhatsAppConversation(
							operation.conversation,
							defaultPhoneNumberId,
						);
						const chunks = formatCarrierMessage("whatsapp", operation.markdown);
						const parts = chunks.length > 0 ? chunks : [operation.markdown];
						const ids: string[] = [];
						for (let i = 0; i < parts.length; i++) {
							const isLast = i === parts.length - 1;
							const buttons = isLast ? (operation.buttons ?? []).slice(0, 3) : [];
							const bodyPayload: Record<string, unknown> =
								buttons.length > 0
									? {
											to,
											type: "interactive",
											interactive: {
												type: "button",
												body: { text: parts[i] ?? "" },
												action: {
													buttons: buttons.map((b) => ({
														type: "reply",
														reply: { id: b.value, title: b.label.slice(0, 20) },
													})),
												},
											},
										}
									: { to, type: "text", text: { body: parts[i] ?? "" } };
							const sentIds = yield* sendWhatsApp(phoneNumberId, bodyPayload, operation.cause);
							ids.push(...sentIds);
						}
						return { kind: "sent", ids } as const;
					}
				}
			}),
		reconcile: (reservation) =>
			checkBindingGenerationForHttp(binding, reservation.bindingId, reservation.generation).pipe(
				Effect.as({ kind: "unknown", reason: "whatsapp_lacks_history_api" } as const),
			),
	};
}
