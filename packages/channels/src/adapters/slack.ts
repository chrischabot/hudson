import { ingressRequest, verifySlackRequest } from "@hudson/events/sources";
import { constantTimeEqual, toOwnedBytes } from "@hudson/protocol/crypto";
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
	CARRIER_UPLOAD_TIMEOUT_MS,
	carrierHttpRequest,
	defaultFetch,
	type HttpCarrierAdapterOptions,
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
	utf8Encoder,
	validateCardButtonsForPlatform,
} from "./shared.ts";

export function isSlackNativeStreamEligible(params: {
	readonly conversation: string;
	readonly recipientUserId?: string;
}): boolean {
	if (params.conversation.startsWith("slack:D")) return true;
	const parts = params.conversation.split(":");
	return parts.length >= 3 && Boolean(parts[2]) && Boolean(params.recipientUserId);
}

function receiveSlackPacket(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		if (binding.runtime === "gateway" || packet.transport === "webhook") {
			if (headerValue(packet.headers, "x-slack-socket-token")) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Socket Mode token rejected on gateway webhook",
						platform: "slack",
						statusCode: 403,
					}),
				);
			}
			const secret = binding.credentials.signingSecret;
			if (!secret) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Missing Slack signing secret",
						platform: "slack",
						statusCode: 401,
					}),
				);
			}
			const req = ingressRequest(
				new Request(packet.url, { method: packet.method, headers: packet.headers }),
				packet.body,
				packet.receivedAt,
			);
			const ok = yield* Effect.promise(() =>
				verifySlackRequest(
					req,
					toOwnedBytes(utf8Encoder.encode(secret)),
					new AbortController().signal,
				),
			);
			if (!ok) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid Slack HMAC-SHA256 signature or stale timestamp",
						platform: "slack",
						statusCode: 401,
					}),
				);
			}
		} else {
			// invariant(AD-32): Slack Socket Mode / listener transport fails closed unless a non-empty secret matches
			const expectedToken =
				binding.credentials.socketForwardingSecret ?? binding.credentials.appToken;
			const gotToken = headerValue(packet.headers, "x-slack-socket-token");
			if (
				!expectedToken ||
				!gotToken ||
				!constantTimeEqual(utf8Encoder.encode(expectedToken), utf8Encoder.encode(gotToken))
			) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_signature",
						message: "Invalid or missing Slack Socket Mode forwarding secret",
						platform: "slack",
						statusCode: 401,
					}),
				);
			}
		}

		const text = yield* decodeUtf8Body("slack", packet.body);
		const contentType = (
			headerValue(packet.headers, "content-type") ?? "application/json"
		).toLowerCase();

		if (contentType.includes("application/x-www-form-urlencoded")) {
			const params = new URLSearchParams(text);
			const interactivePayload = params.get("payload");
			if (interactivePayload) {
				const parsed = yield* parseJsonBody("slack", interactivePayload);
				const payloadType = asStr(parsed.type);
				const user = asObj(parsed.user);
				const userId = asStr(user?.id) ?? null;
				if (payloadType === "view_submission") {
					const view = asObj(parsed.view);
					const channelId = asStr(view?.private_metadata) ?? `slack:D${userId ?? "modal"}`;
					return {
						kind: "messages" as const,
						messages: [
							{
								kind: "modal",
								platform: "slack",
								platformMessageId: asStr(view?.id) ?? `modal:${packet.receivedAt}`,
								conversationId: channelId,
								channelId,
								userId,
								displayName: asStr(user?.name),
								bot: false,
								direct: channelId.startsWith("slack:D"),
								addressed: true,
								text: JSON.stringify(view?.state ?? {}),
								attachments: [],
								receivedAt: packet.receivedAt,
								rawEventType: "view_submission",
							},
						],
					};
				}
				const actions = asArr(parsed.actions);
				const firstAction = asObj(actions[0]);
				const channel = asObj(parsed.channel);
				const container = asObj(parsed.container);
				const msg = asObj(parsed.message);
				const rawChannelId = asStr(channel?.id) ?? asStr(container?.channel_id) ?? "";
				const messageTs = asStr(msg?.ts) ?? asStr(container?.message_ts) ?? "";
				const threadTs = asStr(msg?.thread_ts) ?? messageTs;
				const channelId = `slack:${rawChannelId}`;
				const conversationId = threadTs ? `${channelId}:${threadTs}` : `${channelId}:`;
				return {
					kind: "messages" as const,
					messages: [
						{
							kind: "action",
							platform: "slack",
							platformMessageId: asStr(firstAction?.action_ts) ?? `${messageTs}:action`,
							conversationId,
							channelId,
							userId,
							displayName: asStr(user?.name),
							bot: false,
							direct: rawChannelId.startsWith("D"),
							addressed: true,
							text: asStr(firstAction?.value) ?? asStr(firstAction?.action_id) ?? "",
							attachments: [],
							actionMessageId: messageTs,
							receivedAt: packet.receivedAt,
							rawEventType: payloadType,
						},
					],
				};
			}
			const command = params.get("command") ?? "";
			const argText = params.get("text") ?? "";
			const rawChannelId = params.get("channel_id") ?? "";
			const userId = params.get("user_id");
			const triggerId = params.get("trigger_id") ?? `cmd:${packet.receivedAt}`;
			const channelId = `slack:${rawChannelId}`;
			return {
				kind: "messages" as const,
				messages: [
					{
						kind: "command",
						platform: "slack",
						platformMessageId: triggerId,
						conversationId: `${channelId}:`,
						channelId,
						userId,
						displayName: params.get("user_name") ?? undefined,
						bot: false,
						direct: rawChannelId.startsWith("D"),
						addressed: true,
						text: `${command} ${argText}`.trim(),
						attachments: [],
						receivedAt: packet.receivedAt,
						rawEventType: "slash_command",
					},
				],
			};
		}

		const payload = yield* parseJsonBody("slack", text);
		if (payload.type === "url_verification") {
			const challenge = asStr(payload.challenge);
			if (!challenge) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "invalid_packet",
						message: "Slack url_verification missing challenge",
						platform: "slack",
						statusCode: 400,
					}),
				);
			}
			return {
				kind: "handshake" as const,
				response: {
					status: 200,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ challenge }),
				},
				challengeId: challenge,
			};
		}

		const event = asObj(payload.event);
		if (!event) {
			return { kind: "ignored" as const, reason: "non_event_slack_payload" };
		}
		const eventType = asStr(event.type) ?? "";
		if (eventType !== "message" && eventType !== "app_mention") {
			return { kind: "ignored" as const, reason: `slack_event_${eventType}` };
		}
		const rawChannel = asStr(event.channel) ?? "";
		const ts = asStr(event.ts) ?? "";
		const threadTs = asStr(event.thread_ts) ?? "";
		const channelId = `slack:${rawChannel}`;
		const conversationId = threadTs ? `${channelId}:${threadTs}` : `${channelId}:`;
		const botUserId = binding.credentials.botUserId;
		const msgText = asStr(event.text) ?? "";
		const direct = rawChannel.startsWith("D") || asStr(event.channel_type) === "im";
		const addressed =
			direct ||
			eventType === "app_mention" ||
			(Boolean(botUserId) && msgText.includes(`<@${botUserId}>`));
		const files = asArr(event.files).flatMap((entry): GatewayAttachment[] => {
			const f = asObj(entry);
			if (!f) return [];
			const url = asStr(f.url_private_download) ?? asStr(f.url_private);
			return [
				{
					id: asStr(f.id),
					name: asStr(f.name),
					mimeType: asStr(f.mimetype),
					size: asNum(f.size),
					...(url ? { url } : {}),
				},
			];
		});
		return {
			kind: "messages" as const,
			messages: [
				{
					kind: msgText.trimStart().startsWith("/") ? "command" : "message",
					platform: "slack",
					platformMessageId: ts,
					conversationId,
					channelId,
					userId: asStr(event.user) ?? null,
					displayName: asStr(event.username),
					bot: Boolean(event.bot_id) || event.subtype === "bot_message",
					direct,
					addressed,
					text: msgText,
					attachments: files,
					...(threadTs && threadTs !== ts
						? { replyTo: { platformMessageId: threadTs, excerpt: "" } }
						: {}),
					receivedAt: packet.receivedAt,
					rawEventType: eventType,
				},
			],
		};
	});
}

const SLACK_AMBIGUOUS_API_ERRORS: ReadonlySet<string> = new Set([
	"internal_error",
	"fatal_error",
	"request_timeout",
]);
const SLACK_UNAVAILABLE_API_ERRORS: ReadonlySet<string> = new Set(["service_unavailable"]);

function classifySlackApiFailure(params: {
	readonly method: string;
	readonly error: string;
	readonly headers: Headers;
	readonly mutating: boolean;
	readonly causeId?: string;
}): CarrierFailure {
	if (params.error === "ratelimited") {
		const ra = Number(params.headers.get("retry-after") ?? "30");
		return new CarrierFailure({
			code: "throttled",
			message: `Slack ${params.method} rate limited`,
			platform: "slack",
			statusCode: 429,
			retryAfterMs: Number.isFinite(ra) ? ra * 1_000 : 30_000,
			...(params.causeId ? { causeId: params.causeId } : {}),
		});
	}
	if (SLACK_UNAVAILABLE_API_ERRORS.has(params.error)) {
		return new CarrierFailure({
			code: "unavailable",
			message: `Slack ${params.method} temporarily unavailable: ${params.error}`,
			platform: "slack",
			...(params.causeId ? { causeId: params.causeId } : {}),
		});
	}
	if (SLACK_AMBIGUOUS_API_ERRORS.has(params.error)) {
		return new CarrierFailure({
			code: params.mutating ? "ambiguous" : "unavailable",
			message: `Slack ${params.method} transient failure: ${params.error}`,
			platform: "slack",
			...(params.causeId ? { causeId: params.causeId } : {}),
		});
	}
	return new CarrierFailure({
		code: "rejected",
		message: `Slack ${params.method} failed: ${params.error}`,
		platform: "slack",
		...(params.causeId ? { causeId: params.causeId } : {}),
	});
}

function parseSlackConversation(conversation: string): {
	readonly channel: string;
	readonly threadTs?: string;
} {
	const stripped = conversation.startsWith("slack:") ? conversation.slice(6) : conversation;
	const parts = stripped.split(":");
	const channel = parts[0] ?? stripped;
	const threadTs = parts[1] && parts[1].length > 0 ? parts[1] : undefined;
	return { channel, ...(threadTs ? { threadTs } : {}) };
}

function slackActionBlocks(
	text: string,
	buttons: readonly {
		readonly id: string;
		readonly label: string;
		readonly value: string;
		readonly style?: "primary" | "secondary";
	}[],
	linkButton?: { readonly label: string; readonly url: string },
	literal = false,
): readonly Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [
		{
			type: "section",
			text: literal ? { type: "plain_text", text, emoji: false } : { type: "mrkdwn", text },
		},
	];
	const elements: Record<string, unknown>[] = buttons.map((b, idx) => ({
		type: "button",
		action_id: b.id || `btn_${idx}`,
		text: { type: "plain_text", text: b.label },
		value: b.value,
		...(b.style === "primary" ? { style: "primary" } : {}),
	}));
	if (linkButton) {
		elements.push({
			type: "button",
			action_id: "open_link",
			text: { type: "plain_text", text: linkButton.label },
			url: linkButton.url,
		});
	}
	if (elements.length > 0) {
		blocks.push({ type: "actions", elements });
	}
	return blocks;
}

export function makeSlackAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("slack");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/u, "");
	const token = binding.credentials.botToken ?? "";
	const streamModes = new Map<string, "native" | "edit">();

	const callSlack = (
		method: string,
		payload: Record<string, unknown>,
		mutating: boolean,
		causeId?: string,
	) =>
		carrierHttpRequest({
			platform: "slack",
			fetchImpl,
			url: `${base}/${method}`,
			init: {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json; charset=utf-8",
				},
				body: JSON.stringify(payload),
			},
			mutating,
			...(causeId ? { causeId } : {}),
		}).pipe(
			Effect.flatMap(({ json, headers }) => {
				if (json.ok === false) {
					const err = asStr(json.error) ?? "slack_api_error";
					return Effect.fail(
						classifySlackApiFailure({
							method,
							error: err,
							headers,
							mutating,
							...(causeId ? { causeId } : {}),
						}),
					);
				}
				return Effect.succeed(json);
			}),
		);

	const fetchHistory = (conversation: string, limit: number, cursor?: string) =>
		Effect.gen(function* () {
			const { channel, threadTs } = parseSlackConversation(conversation);
			const endpoint = threadTs ? "conversations.replies" : "conversations.history";
			const qs = new URLSearchParams({ channel, limit: String(limit) });
			if (threadTs) qs.set("ts", threadTs);
			if (cursor) qs.set("cursor", cursor);
			const { json, headers } = yield* carrierHttpRequest({
				platform: "slack",
				fetchImpl,
				url: `${base}/${endpoint}?${qs.toString()}`,
				init: {
					method: "GET",
					headers: { authorization: `Bearer ${token}` },
				},
				mutating: false,
			});
			if (json.ok === false) {
				return yield* Effect.fail(
					classifySlackApiFailure({
						method: endpoint,
						error: asStr(json.error) ?? "unknown",
						headers,
						mutating: false,
					}),
				);
			}
			const botUserId = binding.credentials.botUserId ?? "";
			const messages: HistoryMessage[] = asArr(json.messages).flatMap((entry) => {
				const m = asObj(entry);
				if (!m) return [];
				const ts = asStr(m.ts) ?? "";
				const tsNum = Number.parseFloat(ts);
				const authorId = asStr(m.user) ?? asStr(m.bot_id) ?? "";
				return [
					{
						id: ts,
						threadId: conversation,
						channelId: `slack:${channel}`,
						authorId,
						author: asStr(m.username) ?? authorId,
						text: asStr(m.text) ?? "",
						at: Number.isFinite(tsNum) ? Math.floor(tsNum * 1_000) : 0,
						isMe: Boolean(m.bot_id) || (Boolean(botUserId) && authorId === botUserId),
					},
				];
			});
			const nextCursor = asStr(asObj(json.response_metadata)?.next_cursor) || undefined;
			return { messages, ...(nextCursor ? { nextCursor } : {}) };
		});

	return {
		platform: "slack",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() => receiveSlackPacket(binding, packet)),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM": {
						const res = yield* callSlack("conversations.open", { users: operation.userId }, false);
						const chId = asStr(asObj(res.channel)?.id);
						return { kind: "room", room: chId ? `slack:${chId}:` : null } as const;
					}
					case "history": {
						const hist = yield* fetchHistory(
							operation.conversation,
							operation.options.limit,
							operation.options.cursor,
						);
						return { kind: "history", ...hist } as const;
					}
					case "template":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: "Slack does not support WhatsApp utility templates",
								platform: "slack",
							}),
						);
					case "edit": {
						const { channel } = parseSlackConversation(operation.conversation);
						const text = formatCarrierMessage("slack", operation.markdown)[0] ?? operation.markdown;
						yield* callSlack(
							"chat.update",
							{
								channel,
								ts: operation.id,
								text,
								...(operation.stripButtons ? { blocks: [] } : {}),
							},
							true,
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
					case "cards": {
						yield* validateCardButtonsForPlatform("slack", operation.copies);
						const { channel, threadTs } = parseSlackConversation(operation.conversation);
						const plain = renderCardCopiesPlainText(operation.copies, operation.notice);
						const text = plain;
						const buttons = operation.copies.flatMap((c) => (c.outcome ? [] : c.buttons));
						const linkButton = operation.copies.find((c) => c.linkButton)?.linkButton;
						const blocks = slackActionBlocks(text, buttons, linkButton, true);
						if (operation.messageId) {
							yield* callSlack(
								"chat.update",
								{ channel, ts: operation.messageId, text, blocks, mrkdwn: false },
								true,
								operation.cause,
							);
							return { kind: "sent", ids: [operation.messageId] } as const;
						}
						const res = yield* callSlack(
							"chat.postMessage",
							{
								channel,
								...(threadTs ? { thread_ts: threadTs } : {}),
								text,
								blocks,
								mrkdwn: false,
							},
							true,
							operation.cause,
						);
						return { kind: "sent", ids: [asStr(res.ts) ?? ""] } as const;
					}
					case "card": {
						yield* validateCardButtonsForPlatform("slack", [operation.copy]);
						const { channel, threadTs } = parseSlackConversation(operation.conversation);
						const plain = renderCardCopiesPlainText([operation.copy], operation.notice);
						const text = plain;
						const buttons = operation.copy.outcome ? [] : operation.copy.buttons;
						const blocks = slackActionBlocks(text, buttons, operation.copy.linkButton, true);
						const res = yield* callSlack(
							"chat.postMessage",
							{
								channel,
								...(threadTs ? { thread_ts: threadTs } : {}),
								text,
								blocks,
								mrkdwn: false,
							},
							true,
							operation.cause,
						);
						return { kind: "sent", ids: [asStr(res.ts) ?? ""] } as const;
					}
					case "post": {
						const { channel, threadTs } = parseSlackConversation(operation.conversation);
						const ids: string[] = [];
						if (operation.files.length > 0) {
							const uploaded: { readonly id: string; readonly title: string }[] = [];
							for (const file of operation.files) {
								const fileBytes = file.data ?? new Uint8Array(0);
								const ext = yield* callSlack(
									"files.getUploadURLExternal",
									{ filename: file.filename, length: fileBytes.byteLength || file.bytes },
									true,
									operation.cause,
								);
								const uploadUrl = asStr(ext.upload_url);
								const fileId = asStr(ext.file_id);
								if (!uploadUrl || !fileId) {
									return yield* Effect.fail(
										new CarrierFailure({
											code: "rejected",
											message: "Slack files.getUploadURLExternal missing upload_url or file_id",
											platform: "slack",
											causeId: operation.cause,
										}),
									);
								}
								yield* carrierHttpRequest({
									platform: "slack",
									fetchImpl,
									url: uploadUrl,
									init: {
										method: "POST",
										headers: { "content-type": file.mimeType },
										body: fileBytes,
									},
									mutating: true,
									causeId: operation.cause,
									allowNonJson: true,
									timeoutMs: CARRIER_UPLOAD_TIMEOUT_MS,
								});
								uploaded.push({ id: fileId, title: file.filename });
							}
							const completed = yield* callSlack(
								"files.completeUploadExternal",
								{
									files: uploaded,
									channel_id: channel,
									...(threadTs ? { thread_ts: threadTs } : {}),
									...(operation.markdown ? { initial_comment: operation.markdown } : {}),
								},
								true,
								operation.cause,
							);
							const firstFileId = asStr(asObj(asArr(completed.files)[0])?.id) ?? uploaded[0]?.id;
							if (firstFileId) ids.push(firstFileId);
						}
						if (operation.files.length === 0 || operation.buttons?.length) {
							const chunks = formatCarrierMessage("slack", operation.markdown);
							const parts = chunks.length > 0 ? chunks : [operation.markdown];
							for (let i = 0; i < parts.length; i++) {
								const isLast = i === parts.length - 1;
								const text = parts[i] ?? "";
								const res = yield* callSlack(
									"chat.postMessage",
									{
										channel,
										...(threadTs ? { thread_ts: threadTs } : {}),
										text,
										...(isLast && operation.buttons?.length
											? { blocks: slackActionBlocks(text, operation.buttons) }
											: {}),
									},
									true,
									operation.cause,
								);
								const ts = asStr(res.ts);
								if (ts) ids.push(ts);
							}
						}
						return { kind: "sent", ids } as const;
					}
					case "open": {
						const { channel, threadTs } = parseSlackConversation(operation.conversation);
						const nativeEligible = isSlackNativeStreamEligible({
							conversation: operation.conversation,
							...(operation.recipientUserId ? { recipientUserId: operation.recipientUserId } : {}),
						});
						if (nativeEligible) {
							const res = yield* callSlack(
								"chat.startStream",
								{
									channel,
									...(threadTs ? { thread_ts: threadTs } : {}),
									...(operation.recipientUserId
										? { recipient_user_id: operation.recipientUserId }
										: {}),
									markdown_text: operation.placeholder,
								},
								true,
								operation.cause,
							);
							const ts = asStr(res.ts) ?? "";
							if (ts) streamModes.set(ts, "native");
							return { kind: "sent", ids: [ts] } as const;
						}
						const res = yield* callSlack(
							"chat.postMessage",
							{
								channel,
								...(threadTs ? { thread_ts: threadTs } : {}),
								text: operation.placeholder,
							},
							true,
							operation.cause,
						);
						const ts = asStr(res.ts) ?? "";
						if (ts) streamModes.set(ts, "edit");
						return { kind: "sent", ids: [ts] } as const;
					}
					case "delta": {
						const { channel } = parseSlackConversation(operation.conversation);
						const streamMode = streamModes.get(operation.id);
						if (streamMode === "native") {
							yield* callSlack(
								"chat.appendStream",
								{
									channel,
									ts: operation.id,
									markdown_text: operation.body.delta ?? operation.body.text,
								},
								true,
								operation.cause,
							);
							return { kind: "sent", ids: [operation.id] } as const;
						}
						yield* callSlack(
							"chat.update",
							{
								channel,
								ts: operation.id,
								text: formatCarrierMessage("slack", operation.body.text)[0] ?? operation.body.text,
							},
							true,
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
					case "close": {
						const { channel } = parseSlackConversation(operation.conversation);
						const streamMode = streamModes.get(operation.id);
						streamModes.delete(operation.id);
						const text =
							formatCarrierMessage("slack", operation.body.text)[0] ?? operation.body.text;
						if (streamMode === "native") {
							yield* callSlack(
								"chat.stopStream",
								{
									channel,
									ts: operation.id,
									markdown_text: operation.body.text,
									...(operation.buttons?.length
										? { blocks: slackActionBlocks(text, operation.buttons) }
										: {}),
								},
								true,
								operation.cause,
							);
							return { kind: "sent", ids: [operation.id] } as const;
						}
						yield* callSlack(
							"chat.update",
							{
								channel,
								ts: operation.id,
								text,
								...(operation.buttons?.length
									? { blocks: slackActionBlocks(text, operation.buttons) }
									: {}),
							},
							true,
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
						(m.text === reservation.expectedText ||
							m.text === formatCarrierMessage("slack", reservation.expectedText)[0]),
				);
				if (found.length > 0) {
					return { kind: "confirmed_sent", ids: found.map((m) => m.id) } as const;
				}
				return { kind: "unknown", reason: "no_matching_slack_history_message" } as const;
			}),
	};
}
