import { canonicalBytes } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import {
	decisionViewRef,
	ExecutiveAnswer,
	parseInlineDecision,
} from "@hudson/protocol/decisions-executive";
import { sealObject } from "@hudson/protocol/hpke";
import {
	choiceAnswer,
	type DecideEffect,
	type DecisionRequest,
	type DecisionResult,
	predicateProbability,
} from "@hudson/shared/decisions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { GatewayMessage } from "./algebra.ts";
import {
	buttonData,
	type CardResolutionPayload,
	type ConfirmationAction,
	cardOptions,
	cardTextResolution,
	carrierSpec,
	matchConfirmationWord,
	openCardSpec,
} from "./cards.ts";
import { resolveIdentityInState, verifyOwnerAuthorityInState } from "./contacts.ts";
import { ChannelError, channelProfile, conversationKey } from "./profiles.ts";
import type { ChannelStateSnapshot, ChannelStorageService, StoredCardRecord } from "./storage.ts";

const NATURAL_CARD_REPLY_CONFIDENCE_THRESHOLD = 0.85;

interface ChannelCardReplyClassification {
	readonly command: ConfirmationAction | "other";
	readonly confidence: number;
}

export function buildChannelCardReplyDecisionRequest(params: {
	readonly cardTitle: string;
	readonly replyText: string;
	readonly availableCommands: readonly ConfirmationAction[];
}): DecisionRequest {
	return {
		type: "channel_card_reply",
		purpose: "triage",
		input: [
			{
				role: "user",
				content: JSON.stringify({
					pendingConfirmation: params.cardTitle,
					availableCommands: params.availableCommands,
					ownerReply: params.replyText,
				}),
			},
		],
		questions: [
			{
				name: "intent",
				type: "choice",
				instructions: "Owner reply intent.",
				choices: [
					{ value: "allow", description: "Approve once" },
					{ value: "deny", description: "Reject/cancel/delay" },
					{ value: "always", description: "Pre-authorise recurring" },
					{ value: "other", description: "Question/condition/unrelated" },
				],
			},
			{
				name: "unambiguous",
				type: "predicate",
				instructions: "Unconditional confirmation or denial with no caveats/questions?",
			},
		],
	};
}

export function parseChannelCardReplyResult(
	result: DecisionResult,
): ChannelCardReplyClassification {
	const raw = choiceAnswer(result, "intent")?.choice ?? "other";
	const confidence = predicateProbability(result, "unambiguous", 0);
	const command: ConfirmationAction | "other" =
		raw === "allow" || raw === "deny" || raw === "always" ? raw : "other";
	return { command, confidence };
}

function classifyNaturalCardReplyEffect<E, R>(params: {
	readonly decide: DecideEffect<E, R>;
	readonly cardTitle: string;
	readonly replyText: string;
	readonly availableCommands: readonly ConfirmationAction[];
}): Effect.Effect<ChannelCardReplyClassification, E, R> {
	const request = buildChannelCardReplyDecisionRequest({
		cardTitle: params.cardTitle,
		replyText: params.replyText,
		availableCommands: params.availableCommands,
	});
	return params.decide(request).pipe(Effect.map(parseChannelCardReplyResult));
}

export function deriveChannelAnswerId(bindingId: string, platformMessageId: string): string {
	return derivedKey("channel-answer", bindingId, platformMessageId);
}

export interface AcceptedCardAnswer {
	readonly executive?: ExecutiveAnswer;
	readonly answerId: string;
	readonly interactionId: string;
	readonly threadId: string;
	readonly revision: number;
	readonly actor: string;
	readonly via: string;
	readonly choice: string;
	readonly callDigest?: string;
	readonly allowAlwaysRuleKey?: string;
	readonly resolution: CardResolutionPayload;
}

export type CardInputOutcome =
	| { readonly kind: "not_card_input" }
	| { readonly kind: "reply"; readonly text: string }
	| { readonly kind: "accepted"; readonly answer: AcceptedCardAnswer }
	| { readonly kind: "uncertain"; readonly leftOpen: true };

interface PreTransactionAttempt {
	readonly status: "not_card" | "reply" | "classify" | "ready";
	readonly replyText?: string;
	readonly classify?: {
		readonly title: string;
		readonly text: string;
		readonly available: readonly ConfirmationAction[];
	};
	readonly ready?: AcceptedCardAnswer;
	readonly outboundId?: string;
}

function findMatchingCardRows(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	platform: string,
	m: GatewayMessage,
	button: boolean,
	short: string | undefined,
): readonly StoredCardRecord[] {
	const room = conversationKey(bindingId, m.conversationId);
	const slackButton = button && platform === "slack" && /^slack:[A-Z][A-Z0-9]*$/u.test(m.channelId);
	const originalSlackRoom =
		slackButton && m.actionMessageId && m.conversationId === `${m.channelId}:${m.actionMessageId}`
			? conversationKey(bindingId, `${m.channelId}:`)
			: room;

	const all = [...state.cards.values()];
	if (slackButton && short) {
		return all.filter(
			(c) =>
				c.bindingId === bindingId &&
				(c.conversationId === room || c.conversationId === originalSlackRoom) &&
				c.shortId === short &&
				c.platformMessageId === (m.actionMessageId ?? ""),
		);
	}
	if (short) {
		return all.filter(
			(c) =>
				c.bindingId === bindingId &&
				c.conversationId === room &&
				c.shortId === short &&
				(!button || !m.actionMessageId || c.platformMessageId === m.actionMessageId),
		);
	}
	if (m.replyTo) {
		return all.filter(
			(c) =>
				c.bindingId === bindingId &&
				c.conversationId === room &&
				c.platformMessageId === m.replyTo?.platformMessageId,
		);
	}
	return [];
}

function answerAad(accountId: string, answerId: string): Uint8Array<ArrayBuffer> {
	return canonicalBytes([accountId, "channel-answer", answerId]);
}

export function acceptCardInputEffect<E = never, R = never>(params: {
	readonly storage: ChannelStorageService;
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
	readonly bindingId: string;
	readonly message: GatewayMessage;
	readonly decide?: DecideEffect<E, R>;
}): Effect.Effect<CardInputOutcome, ChannelError | E, R> {
	const { storage, accountId, ingressKey, bindingId, message, decide } = params;
	const text = message.text.trim();
	const button = message.kind === "action" && text.startsWith("i:");
	const command =
		(message.kind === "message" || message.kind === "command") &&
		/^\/(approve|deny)\b/iu.test(text);
	const short = button
		? /^i:([A-HJ-Z]{5}):/u.exec(text)?.[1]
		: command
			? /^\/(?:approve|deny)\s+([A-HJ-Z]{5})$/iu.exec(text)?.[1]?.toUpperCase()
			: undefined;

	const evaluateOnce = (
		now: number,
		preclassifiedCommand?: ConfirmationAction,
	): Effect.Effect<PreTransactionAttempt, ChannelError> =>
		storage.read((state) =>
			Effect.gen(function* () {
				if (!button && !command && (!message.replyTo || message.kind !== "message")) {
					return { status: "not_card" as const };
				}
				if ((button || command) && !short) {
					return { status: "reply" as const, replyText: "Invalid card selection" };
				}
				const rows = findMatchingCardRows(
					state,
					bindingId,
					message.platform,
					message,
					button,
					short,
				);
				if (rows.length === 0) {
					return button || command
						? { status: "reply" as const, replyText: "Already answered" }
						: { status: "not_card" as const };
				}
				// invariant(AD-32): only verified paired human owner can answer cards; display names/quotes confer no authority
				if (!verifyOwnerAuthorityInState(state, bindingId, message)) {
					return {
						status: "reply" as const,
						replyText: "Only the linked owner can answer this card",
					};
				}
				const row =
					rows.length === 1
						? rows[0]
						: rows.find((r) => r.shortId === text.split(/\s+/u).at(-1)?.toUpperCase());
				if (!row) {
					return {
						status: "reply" as const,
						replyText: "Include the five-letter code of the card you are answering",
					};
				}
				if (
					row.status !== "open" ||
					!row.specSealed ||
					(row.expiresAt !== null && row.expiresAt <= now)
				) {
					return { status: "reply" as const, replyText: "Already answered" };
				}
				const spec = carrierSpec(
					yield* openCardSpec(ingressKey, accountId, row),
					channelProfile(message.platform),
				);
				if (spec.presentation === "link" || !spec.view.canAnswer) {
					return { status: "reply" as const, replyText: "Open in Hudson to respond" };
				}

				const options = cardOptions(spec);
				let choice = text;
				let resolution: CardResolutionPayload | undefined;

				if (button) {
					const index = Number(text.split(":")[2]);
					const option = options[index];
					if (!option || buttonData(row.shortId, index, spec, option) !== text) {
						return { status: "reply" as const, replyText: "Invalid card selection" };
					}
					if (option.reply) {
						return {
							status: "reply" as const,
							replyText: "Reply to the original card with your answer",
						};
					}
					choice = option.label;
					resolution = option.resolution;
				} else if (spec.executive) {
					const parsed = parseInlineDecision(text, spec.executive.card.options);
					if (!parsed)
						return {
							status: "reply" as const,
							replyText: "Choose one of the displayed options with an optional spending cap.",
						};
					resolution = { kind: "decision", outcome: "responded", text };
				} else if (command || row.kind === "approval") {
					const tokens = text.split(/\s+/u);
					const word = tokens[0] ?? "";
					let action: ConfirmationAction | undefined = command
						? word.toLowerCase() === "/approve"
							? "allow"
							: "deny"
						: matchConfirmationWord(word, spec.interfaceLanguages ?? ["en"]);
					const expectedTokens = rows.length === 1 ? 1 : 2;
					if (!command && (!action || tokens.length !== expectedTokens)) {
						if (preclassifiedCommand) {
							action = preclassifiedCommand;
						} else if (decide && rows.length === 1) {
							const available = options
								.map((o) => o.command)
								.filter(
									(cmd): cmd is ConfirmationAction =>
										cmd === "allow" || cmd === "deny" || cmd === "always",
								);
							return {
								status: "classify" as const,
								classify: {
									title: spec.view.title ?? "Confirmation",
									text,
									available,
								},
							};
						} else if (tokens.length !== expectedTokens) {
							return {
								status: "reply" as const,
								replyText: "Reply with a confirmation action",
							};
						}
					}
					const option = action ? options.find((o) => o.command === action) : undefined;
					if (option) {
						resolution = option.resolution;
						choice = option.label;
					}
				} else if (/^\d+$/u.test(text) && options.length > 0) {
					const option = options[Number(text) - 1];
					if (option?.reply) {
						return {
							status: "reply" as const,
							replyText: "Reply to the original card with your answer",
						};
					}
					if (option) {
						resolution = option.resolution;
						choice = option.label;
					}
				} else {
					resolution = cardTextResolution(spec, text);
				}

				if (!resolution) {
					return { status: "reply" as const, replyText: "Invalid card selection" };
				}

				const executive = spec.executive
					? Schema.decodeUnknownOption(ExecutiveAnswer)({
							scope: spec.executive.scope,
							...(spec.executive.seat ? { seat: spec.executive.seat } : {}),
							thread: row.threadId,
							reply: {
								text: button ? choice : text,
								selectedId: row.interactionId,
								...(button ? { optionIndex: Number(text.split(":")[2]) } : {}),
								displayed: [decisionViewRef(spec.executive.scope, spec.executive.card)],
							},
						})
					: undefined;
				if (executive?._tag === "None")
					return { status: "reply" as const, replyText: "Refresh this decision before answering." };
				const identity = resolveIdentityInState(state, bindingId, message.userId);
				if (identity?.principalKind !== "owner") {
					return {
						status: "reply" as const,
						replyText: "Only the linked owner can answer this card",
					};
				}

				const actor = identity.display || identity.platformUserId;
				const answerId = deriveChannelAnswerId(bindingId, message.platformMessageId);
				const allowAlwaysRuleKey =
					spec.presentation === "interaction" ? spec.view.confirm?.allowAlways?.ruleKey : undefined;

				return {
					status: "ready" as const,
					outboundId: row.outboundId,
					ready: {
						answerId,
						...(executive ? { executive: executive.value } : {}),
						interactionId: row.interactionId,
						threadId: row.threadId,
						revision: row.revision,
						actor,
						via: message.platform,
						choice,
						...(spec.callDigest ? { callDigest: spec.callDigest } : {}),
						...(allowAlwaysRuleKey ? { allowAlwaysRuleKey } : {}),
						resolution,
					},
				};
			}),
		);

	const persistAnswer = (
		answer: AcceptedCardAnswer,
		outboundId: string | undefined,
		now: number,
	): Effect.Effect<CardInputOutcome, ChannelError> =>
		Effect.gen(function* () {
			const receiptKey = derivedKey("channel-receipt", bindingId, message.platformMessageId);
			const sealedBody = yield* sealObject({
				key: ingressKey,
				aad: answerAad(accountId, answer.answerId),
				plaintext: canonicalBytes(answer),
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);

			return yield* storage.transact((state) =>
				Effect.sync(() => {
					// invariant(AD-32): recheck identity, receipt, and card open revision atomically on commit
					if (!verifyOwnerAuthorityInState(state, bindingId, message)) {
						return {
							kind: "reply" as const,
							text: "Only the linked owner can answer this card",
						};
					}
					const dup = state.intakeReceipts.get(receiptKey);
					if (dup?.kind === "channel_answer") {
						return { kind: "accepted" as const, answer };
					}
					const card = outboundId ? state.cards.get(outboundId) : undefined;
					if (
						card === undefined ||
						card.status !== "open" ||
						(card.expiresAt !== null && card.expiresAt <= now)
					) {
						return { kind: "reply" as const, text: "Already answered" };
					}
					state.cardAnswers.set(answer.answerId, {
						answerId: answer.answerId,
						interactionId: answer.interactionId,
						threadId: answer.threadId,
						revision: answer.revision,
						bindingId,
						bodySealed: sealedBody,
						createdAt: now,
					});
					state.intakeReceipts.set(receiptKey, {
						bindingId,
						eventKey: receiptKey,
						kind: "channel_answer",
						ref: answer.answerId,
						at: now,
					});
					return { kind: "accepted" as const, answer };
				}),
			);
		});

	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const first = yield* evaluateOnce(now);
		if (first.status === "not_card") return { kind: "not_card_input" as const };
		if (first.status === "reply") return { kind: "reply" as const, text: first.replyText ?? "" };
		if (first.status === "ready" && first.ready) {
			return yield* persistAnswer(first.ready, first.outboundId, now);
		}
		if (first.status === "classify" && first.classify && decide) {
			// invariant(AD-32): run channel_card_reply utility classifier OUTSIDE storage transaction; propagate interruption/cancellation
			const classified = yield* classifyNaturalCardReplyEffect({
				decide,
				cardTitle: first.classify.title,
				replyText: first.classify.text,
				availableCommands: first.classify.available,
			});
			if (
				classified.command === "other" ||
				classified.confidence < NATURAL_CARD_REPLY_CONFIDENCE_THRESHOLD
			) {
				return { kind: "uncertain" as const, leftOpen: true as const };
			}
			const afterNow = yield* Clock.currentTimeMillis;
			const second = yield* evaluateOnce(afterNow, classified.command);
			if (second.status === "ready" && second.ready) {
				return yield* persistAnswer(second.ready, second.outboundId, afterNow);
			}
			if (second.status === "reply") {
				return { kind: "reply" as const, text: second.replyText ?? "" };
			}
			return { kind: "uncertain" as const, leftOpen: true as const };
		}
		return { kind: "uncertain" as const, leftOpen: true as const };
	});
}
