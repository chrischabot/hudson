import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { ChannelError, conversationKey } from "./profiles.ts";
import { type ChannelStateSnapshot, type ChannelStorageService, waUsageKey } from "./storage.ts";

export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1_000;

const TEMPLATE_NAME_RE = /^[a-z0-9_]+$/u;
const TEMPLATE_LANG_RE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/u;

type WhatsAppWindowDecision =
	| { readonly kind: "other" }
	| { readonly kind: "service"; readonly phoneNumberId: string; readonly endsAt: number }
	| {
			readonly kind: "template";
			readonly phoneNumberId: string;
			readonly name: string;
			readonly language: string;
	  }
	| { readonly kind: "fallthrough"; readonly phoneNumberId: string };

interface WhatsAppTemplatePayload {
	readonly name: string;
	readonly language: string;
	readonly components: readonly [
		{
			readonly type: "body";
			readonly parameters: readonly [{ readonly type: "text"; readonly text: string }];
		},
		{
			readonly type: "button";
			readonly sub_type: "quick_reply";
			readonly index: 0;
			readonly parameters: readonly [{ readonly type: "payload"; readonly payload: string }];
		},
	];
}

interface WhatsAppMonthlyUsage {
	readonly phoneNumberId: string;
	readonly month: string;
	readonly serviceReplyCount: number;
}

function utcMonthKey(timestampMs: number): string {
	return new Date(timestampMs).toISOString().slice(0, 7);
}

export function incrementWhatsAppUsageInState(
	state: ChannelStateSnapshot,
	phoneNumberId: string,
	nowMs: number,
): WhatsAppMonthlyUsage {
	const month = utcMonthKey(nowMs);
	const key = waUsageKey(phoneNumberId, month);
	const next = (state.waUsage.get(key) ?? 0) + 1;
	state.waUsage.set(key, next);
	return { phoneNumberId, month, serviceReplyCount: next };
}

export function buildWhatsAppUtilityTemplate(params: {
	readonly outboundId: string;
	readonly markdown: string;
	readonly name: string;
	readonly language: string;
}): WhatsAppTemplatePayload {
	return {
		name: params.name,
		language: params.language,
		components: [
			{ type: "body", parameters: [{ type: "text", text: params.markdown }] },
			{
				type: "button",
				sub_type: "quick_reply",
				index: 0,
				parameters: [{ type: "payload", payload: `continue:${params.outboundId}` }],
			},
		],
	};
}

export interface WhatsAppWindowService {
	readonly decide: (
		bindingId: string,
		conversationId: string,
	) => Effect.Effect<WhatsAppWindowDecision, ChannelError>;
	readonly recordConfirmedServiceReply: (
		phoneNumberId: string,
	) => Effect.Effect<WhatsAppMonthlyUsage, ChannelError>;
	readonly monthlyUsage: (
		phoneNumberId: string,
	) => Effect.Effect<WhatsAppMonthlyUsage, ChannelError>;
}

export function makeWhatsAppWindow(storage: ChannelStorageService): WhatsAppWindowService {
	const decide: WhatsAppWindowService["decide"] = (bindingId, conversationId) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.read((state) => {
				const binding = state.bindings.get(bindingId);
				if (binding?.status !== "active") {
					return Effect.fail(
						new ChannelError({
							code: "binding_not_found",
							message: `Unknown active channel binding: ${bindingId}`,
						}),
					);
				}
				if (binding.platform !== "whatsapp") {
					return Effect.succeed<WhatsAppWindowDecision>({ kind: "other" });
				}
				const phoneNumberId = binding.credentials.phoneNumberId;
				if (!phoneNumberId) {
					return Effect.fail(
						new ChannelError({
							code: "invalid_argument",
							message: "WhatsApp binding missing phoneNumberId",
							platform: "whatsapp",
						}),
					);
				}

				const scoped = state.conversations.get(conversationKey(bindingId, conversationId));
				const legacy = state.conversations.get(conversationId);
				const lastInbound = Math.max(
					scoped?.lastInboundAt ?? -1,
					legacy && legacy.bindingId === bindingId ? (legacy.lastInboundAt ?? -1) : -1,
				);

				// invariant(AD-32): inside 24h customer service window use service reply; outside use configured utility template or owner fallback
				if (lastInbound >= 0 && lastInbound + WHATSAPP_SERVICE_WINDOW_MS > now) {
					return Effect.succeed<WhatsAppWindowDecision>({
						kind: "service",
						phoneNumberId,
						endsAt: lastInbound + WHATSAPP_SERVICE_WINDOW_MS,
					});
				}

				const tplName = binding.credentials.utilityTemplate;
				const tplLang = binding.credentials.templateLanguage;
				if (
					tplName &&
					tplLang &&
					TEMPLATE_NAME_RE.test(tplName) &&
					TEMPLATE_LANG_RE.test(tplLang)
				) {
					return Effect.succeed<WhatsAppWindowDecision>({
						kind: "template",
						phoneNumberId,
						name: tplName,
						language: tplLang,
					});
				}

				return Effect.succeed<WhatsAppWindowDecision>({
					kind: "fallthrough",
					phoneNumberId,
				});
			});
		});

	const recordConfirmedServiceReply: WhatsAppWindowService["recordConfirmedServiceReply"] = (
		phoneNumberId,
	) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.sync(() => incrementWhatsAppUsageInState(state, phoneNumberId, now)),
			);
		});

	const monthlyUsage: WhatsAppWindowService["monthlyUsage"] = (phoneNumberId) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const month = utcMonthKey(now);
			const key = waUsageKey(phoneNumberId, month);
			const count = yield* storage.read((state) => Effect.succeed(state.waUsage.get(key) ?? 0));
			return { phoneNumberId, month, serviceReplyCount: count };
		});

	return {
		decide,
		recordConfirmedServiceReply,
		monthlyUsage,
	};
}
