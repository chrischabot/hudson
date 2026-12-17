import { canonicalBytes } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes, sha256, toOwnedBytes } from "@hudson/protocol/crypto";
import {
	type DisplayedDecision,
	decisionViewRef,
	type PublishedDecision,
} from "@hudson/protocol/decisions-executive";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import { validateSuggestedReplies } from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	CarrierFailure,
	ChannelAdapterService,
	RenderedCardBlock,
	RenderedCardButton,
} from "./algebra.ts";
import {
	ChannelError,
	type ChannelPlatform,
	type ChannelProfile,
	channelProfile,
	conversationKey,
	encodeUlidAt,
	formatTelegramMarkdownV2,
	renderCardCopiesPlainText,
} from "./profiles.ts";
import {
	type CardCopyResolutionRecord,
	type ChannelStateSnapshot,
	type ChannelStorageService,
	cardCopyResolutionKey,
	cardRouteKey,
	interactionKey,
	type StoredCardRecord,
} from "./storage.ts";

export type ConfirmationAction = "allow" | "deny" | "always";

export const CONFIRMATION_VOCABULARY: Readonly<
	Record<string, Readonly<Record<ConfirmationAction, readonly string[]>>>
> = {
	en: { allow: ["yes", "ok", "allow"], deny: ["no", "deny"], always: ["always"] },
	de: { allow: ["ja", "ok", "erlauben"], deny: ["nein", "ablehnen"], always: ["immer"] },
	es: { allow: ["sí", "ok", "permitir"], deny: ["no", "denegar"], always: ["siempre"] },
	fr: { allow: ["oui", "ok", "autoriser"], deny: ["non", "refuser"], always: ["toujours"] },
	it: { allow: ["sì", "ok", "consenti"], deny: ["no", "nega"], always: ["sempre"] },
	nl: { allow: ["ja", "ok", "toestaan"], deny: ["nee", "weigeren"], always: ["altijd"] },
	pt: { allow: ["sim", "ok", "permitir"], deny: ["não", "negar"], always: ["sempre"] },
	ja: { allow: ["はい", "許可"], deny: ["いいえ", "拒否"], always: ["常に"] },
	zh: { allow: ["是", "允许", "允許"], deny: ["否", "拒绝", "拒絕"], always: ["总是", "總是"] },
};

export const SUPPORTED_CONFIRMATION_LANGUAGES = Object.keys(
	CONFIRMATION_VOCABULARY,
) as readonly string[];

function alwaysReplyWord(languages: readonly string[]): string | undefined {
	for (const locale of languages) {
		const language = locale.split("-")[0]?.toLowerCase();
		if (language && Object.hasOwn(CONFIRMATION_VOCABULARY, language)) {
			return CONFIRMATION_VOCABULARY[language]?.always[0];
		}
	}
	return undefined;
}

export function matchConfirmationWord(
	word: string,
	languages: readonly string[],
): ConfirmationAction | undefined {
	for (const locale of languages) {
		const language = locale.split("-")[0]?.toLowerCase();
		const words =
			language && Object.hasOwn(CONFIRMATION_VOCABULARY, language)
				? CONFIRMATION_VOCABULARY[language]
				: undefined;
		if (!words) continue;
		const folded = word.normalize("NFC").toLocaleLowerCase(language);
		for (const action of ["allow", "deny", "always"] as const) {
			if (words[action].includes(folded)) return action;
		}
	}
	return undefined;
}

interface CardFormOption {
	readonly label: string;
	readonly value: string;
	readonly recommended?: boolean;
}

interface CardFormField {
	readonly key: string;
	readonly type: { readonly value: "single" | "text" | "number" | "boolean" };
	readonly description?: string;
	readonly private?: boolean;
	readonly options?: readonly CardFormOption[];
}

interface CardConfirmPurchase {
	readonly merchant: string;
	readonly items: readonly {
		readonly quantity: number;
		readonly title: string;
		readonly unit: string;
	}[];
	readonly totals: readonly { readonly label: string; readonly value: string }[];
	readonly total: string;
	readonly shipTo?: string;
	readonly delivery?: string;
	readonly cancellation?: string;
	readonly previous?: { readonly total: string };
	readonly defaultsUsed: readonly string[];
	readonly modelRead: readonly string[];
}

interface CardConfirmPreview {
	readonly title: string;
	readonly reason?: string;
	readonly fields: readonly { readonly label: string; readonly value: string }[];
	readonly text?: string;
	readonly allowAlways?: { readonly label: string; readonly ruleKey?: string };
	readonly purchase?: CardConfirmPurchase;
}

interface InteractionCardView {
	readonly id: string;
	readonly threadId: string;
	readonly revision: number;
	readonly kind: {
		readonly value: "approval" | "plan_review" | "decision" | "question" | "elicitation";
	};
	readonly title: string;
	readonly context?: string;
	readonly createdAt: number;
	readonly expiresAt?: number;
	readonly canAnswer: boolean;
	readonly askedBy?: { readonly name: string; readonly project?: { readonly name: string } };
	readonly confirm?: CardConfirmPreview;
	readonly plan?: { readonly revision: number; readonly summary?: string };
	readonly decision?: {
		readonly default?: { readonly text: string; readonly at: number };
		readonly limit?: { readonly name: string; readonly value: string; readonly stopped: string };
		readonly waiting?: string;
		readonly stalled?: boolean;
	};
	readonly elicitation?: {
		readonly mode: { readonly value: "form" | "url" };
		readonly message?: string;
	};
	readonly form?: readonly CardFormField[];
}

export type CardSpec =
	| {
			readonly presentation: "interaction";
			readonly executive?: {
				readonly scope: string;
				readonly card: DisplayedDecision;
				readonly seat: PublishedDecision["seat"];
			};
			readonly view: InteractionCardView;
			readonly link: string;
			readonly callDigest?: string;
			readonly interfaceLanguages?: readonly string[];
	  }
	| {
			readonly presentation: "link";
			readonly homeScope?: string;
			readonly kind: "secret" | "browser_handoff";
			readonly interactionId: string;
			readonly threadId: string;
			readonly revision: number;
			readonly title: string;
			readonly link: string;
			readonly expiresAt?: number;
	  };

export function executiveDecisionCard(
	scope: string,
	threadId: string,
	card: DisplayedDecision,
	link: string,
	createdAt: number,
	seat: PublishedDecision["seat"],
): CardSpec {
	return {
		presentation: "interaction",
		executive: { scope, card, seat },
		link,
		callDigest: decisionViewRef(scope, card).digest,
		view: {
			id: card.id,
			threadId,
			revision: card.version,
			kind: { value: "decision" },
			title: card.question,
			context:
				"Decision " +
				card.id +
				" · revision " +
				card.version +
				(card.approval
					? "\nApproving option: " +
						card.approval.option +
						"\n" +
						JSON.stringify(card.approval.terms)
					: ""),
			createdAt,
			canAnswer: true,
			...(card.approval ? { expiresAt: card.approval.terms.expiresMs } : {}),
		},
	};
}
export type CardResolutionPayload =
	| { readonly kind: "approval"; readonly decision: "allow_once" | "deny" | "allow_always" }
	| {
			readonly kind: "plan_review";
			readonly outcome: "approve" | "reject" | "request_changes";
			readonly feedback?: string;
			readonly planRevision: number;
	  }
	| {
			readonly kind: "decision" | "question";
			readonly outcome: "answered";
			readonly answers: Readonly<Record<string, { readonly selected: readonly string[] }>>;
	  }
	| {
			readonly kind: "decision" | "question";
			readonly outcome: "responded";
			readonly text: string;
	  }
	| {
			readonly kind: "elicitation";
			readonly action: "accept";
			readonly content: Readonly<Record<string, string | number | boolean>>;
	  };

interface CardOption {
	readonly label: string;
	readonly primary: boolean;
	readonly reply?: true;
	readonly resolution?: CardResolutionPayload;
	readonly command?: ConfirmationAction;
}

interface CardCopy {
	readonly shortId: string;
	readonly spec: CardSpec;
	readonly outcome?: string;
}

type RoutedCardFrame =
	| {
			readonly t: "card";
			readonly outboundId: string;
			readonly conversationId: string;
			readonly bindingId?: string;
			readonly card: CardSpec;
	  }
	| {
			readonly t: "card.owner";
			readonly bindingId?: string;
			readonly card: CardSpec;
	  }
	| {
			readonly t: "card.resolve";
			readonly interactionId: string;
			readonly outcome: string;
			readonly answeredBy: string;
			readonly answeredVia: string;
			readonly answeredAt?: number;
			readonly revision?: number;
			readonly note?: string;
	  };

const SHORT_CARD_ALPHABET = "ABCDEFGHJKLMNOPQRSTUVWXYZ";
const CONFIRMATION_GROUP_WINDOW_MS = 60_000;
const SUGGESTED_REPLY_TTL_MS = 7 * 86_400_000;

const SUGGESTED_REPLY_CARD_TOKEN_RE = /^sr:([0-9a-z]{6,16}):(\d+)$/u;
const SUGGESTED_REPLY_LEGACY_TOKEN_RE = /^sr:(\d+)$/u;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function shortCardId(interactionId: string, salt = 0): string {
	const digest = sha256(canonicalBytes(["channel-card", interactionId, salt]));
	let value = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0);
	let text = "";
	for (let i = 0; i < 5; i++) {
		text += SHORT_CARD_ALPHABET.charAt(value % SHORT_CARD_ALPHABET.length);
		value = Math.floor(value / SHORT_CARD_ALPHABET.length);
	}
	return text;
}

export function cardIdentity(spec: CardSpec): {
	readonly id: string;
	readonly threadId: string;
	readonly revision: number;
	readonly kind: string;
	readonly expiresAt?: number;
} {
	return spec.presentation === "link"
		? {
				id: spec.interactionId,
				threadId: spec.threadId,
				revision: spec.revision,
				kind: spec.kind,
				...(spec.expiresAt !== undefined ? { expiresAt: spec.expiresAt } : {}),
			}
		: {
				id: spec.view.id,
				threadId: spec.view.threadId,
				revision: spec.view.revision,
				kind: spec.view.kind.value,
				...(spec.view.expiresAt !== undefined ? { expiresAt: spec.view.expiresAt } : {}),
			};
}

function isPrivateFormField(field: CardFormField): boolean {
	if (field.private) return true;
	return /(?:password|secret|token|api[_-]?key|credential|passphrase)/iu.test(field.key);
}

export function cardOptions(spec: CardSpec): readonly CardOption[] {
	if (spec.presentation === "link") return [];
	const v = spec.view;
	const kind = v.kind.value;
	if (!v.canAnswer) return [];
	if (spec.executive)
		return spec.executive.card.options.map((label) => ({
			label,
			primary: spec.executive?.card.approval?.option === label,
			resolution: { kind: "decision", outcome: "responded", text: label },
		}));
	if (kind === "approval") {
		if (!v.confirm || !spec.callDigest) {
			throw new ChannelError({
				code: "invalid_argument",
				message: "Confirmation is missing the host preview or call digest",
			});
		}
		const choices: CardOption[] = [
			{
				label: "Allow",
				primary: true,
				command: "allow",
				resolution: { kind, decision: "allow_once" },
			},
			{
				label: "Deny",
				primary: false,
				command: "deny",
				resolution: { kind, decision: "deny" },
			},
		];
		if (v.confirm.allowAlways) {
			choices.push({
				label: v.confirm.allowAlways.label,
				primary: false,
				command: "always",
				resolution: { kind, decision: "allow_always" },
			});
		}
		return choices;
	}
	if (kind === "plan_review" && v.plan) {
		const planRevision = v.plan.revision;
		return [
			{ label: "Approve", primary: true, resolution: { kind, outcome: "approve", planRevision } },
			{ label: "Request changes", primary: false, reply: true },
			{ label: "Reject", primary: false, resolution: { kind, outcome: "reject", planRevision } },
		];
	}
	if (kind === "decision" || kind === "question") {
		const field = v.form?.[0];
		if (v.form?.length !== 1 || !field || field.type.value !== "single") return [];
		return [...(field.options ?? [])]
			.sort((a, b) => Number(Boolean(b.recommended)) - Number(Boolean(a.recommended)))
			.map(
				(option): CardOption => ({
					label: option.label,
					primary: option.recommended ?? false,
					resolution: {
						kind,
						outcome: "answered",
						answers: { [field.key]: { selected: [option.value] } },
					},
				}),
			)
			.concat({ label: "Other…", primary: false, reply: true });
	}
	return [];
}

function replyField(spec: CardSpec): CardFormField | undefined {
	if (spec.presentation !== "interaction" || spec.view.form?.length !== 1) return undefined;
	const field = spec.view.form[0];
	if (
		field &&
		!isPrivateFormField(field) &&
		["single", "text", "number", "boolean"].includes(field.type.value)
	) {
		return field;
	}
	return undefined;
}

function mayReplyToCard(spec: CardSpec): boolean {
	return (
		spec.presentation === "interaction" &&
		(spec.view.kind.value === "plan_review" ||
			(Boolean(replyField(spec)) && spec.view.elicitation?.mode.value !== "url"))
	);
}

export function cardTextResolution(
	spec: CardSpec,
	text: string,
): CardResolutionPayload | undefined {
	if (spec.presentation === "link" || !text.trim()) return undefined;
	const v = spec.view;
	const kind = v.kind.value;
	if (kind === "plan_review" && v.plan) {
		const word = text.trim().toLowerCase();
		if (word === "approve" || word === "reject") {
			return { kind, outcome: word, planRevision: v.plan.revision };
		}
		return { kind, outcome: "request_changes", feedback: text, planRevision: v.plan.revision };
	}
	const field = replyField(spec);
	if (!field || v.elicitation?.mode.value === "url") return undefined;
	if (kind === "question" || kind === "decision") {
		return { kind, outcome: "responded", text };
	}
	if (kind === "elicitation") {
		let value: string | number | boolean = text;
		if (field.type.value === "number") {
			value = Number(text);
			if (!Number.isFinite(value)) return undefined;
		}
		if (field.type.value === "boolean") {
			if (!/^(true|false)$/iu.test(text.trim())) return undefined;
			value = text.trim().toLowerCase() === "true";
		}
		if (field.options?.length && !field.options.some((o) => o.value === value)) return undefined;
		return { kind, action: "accept", content: { [field.key]: value } };
	}
	return undefined;
}

export function buttonData(
	shortId: string,
	index: number,
	spec: CardSpec,
	option: CardOption,
): string {
	const approval = option.command === "allow" || option.command === "always";
	const suffix =
		spec.presentation === "interaction" && (approval || spec.executive) && spec.callDigest
			? `:${spec.callDigest.slice(0, 16)}`
			: "";
	return `i:${shortId}:${index}${suffix}`;
}

function decisionDetails(spec: CardSpec): readonly string[] {
	if (spec.presentation !== "interaction") return [];
	const { askedBy, createdAt, decision } = spec.view;
	const at = decision?.default && new Date(decision.default.at).toUTCString();
	return [
		askedBy && [`Asked by ${askedBy.name}`, askedBy.project?.name].filter(Boolean).join(" · "),
		decision?.default && `Default: ${decision.default.text} · ${at}`,
		decision?.limit &&
			`${decision.limit.name} · ${decision.limit.value}. ${decision.limit.stopped}`,
		decision?.waiting,
		decision?.stalled && `Stalled since ${new Date(createdAt).toUTCString()}`,
	].filter((line): line is string => Boolean(line));
}

export function carrierSpec(spec: CardSpec, profile: ChannelProfile): CardSpec {
	if (spec.presentation !== "interaction" || !spec.executive) return spec;
	const blocks = renderBlocks([{ shortId: "AAAAA", spec }], profile);
	const full = renderCardCopiesPlainText(blocks, "");
	const controlsFit =
		profile.dialect !== "mrkdwn" ||
		blocks.every(
			(block) =>
				block.buttons.every(
					(b) => Array.from(b.label).length <= 75 && b.id.length <= 255 && b.value.length <= 2000,
				) &&
				(!block.linkButton ||
					(Array.from(block.linkButton.label).length <= 75 && block.linkButton.url.length <= 3000)),
		);
	if (
		controlsFit &&
		utf8Encoder.encode(profile.dialect === "MarkdownV2" ? formatTelegramMarkdownV2(full) : full)
			.length <=
			(profile.dialect === "mrkdwn" ? Math.min(3000, profile.maxLength) : profile.maxLength)
	)
		return spec;
	return {
		presentation: "link",
		homeScope: spec.executive.scope,
		kind: "browser_handoff",
		interactionId: spec.view.id,
		threadId: spec.view.threadId,
		revision: spec.view.revision,
		title: "Open decision in Hudson",
		link: spec.link,
	};
}
function cardPreviewText(spec: CardSpec): string {
	if (spec.presentation === "link") return spec.title;
	const { view: v } = spec;
	const c = v.confirm;
	const plan = v.plan;
	if (v.kind.value === "elicitation" && !mayReplyToCard(spec)) return v.title;
	if (!c) {
		return [
			v.title,
			...decisionDetails(spec),
			v.context,
			plan?.summary,
			v.elicitation?.message,
			v.form?.length === 1 ? v.form[0]?.description : undefined,
		]
			.filter(Boolean)
			.join("\n");
	}
	const p = c.purchase;
	return [
		c.title,
		c.reason,
		...c.fields.map((f) => `${f.label}: ${f.value}`),
		...(p
			? [
					p.merchant,
					...p.items.map((i) => `${i.quantity} × ${i.title} · ${i.unit}`),
					...p.totals.map((t) => `${t.label}: ${t.value}`),
					p.total,
					p.shipTo,
					p.delivery,
					p.cancellation,
					p.previous && `Previous total: ${p.previous.total}`,
					p.defaultsUsed.length ? `Defaults used: ${p.defaultsUsed.join(", ")}` : undefined,
					p.modelRead.length ? `Read from the page: ${p.modelRead.join(", ")}` : undefined,
				]
			: []),
		c.text,
	]
		.filter(Boolean)
		.join("\n");
}

export function renderChannelCardBlocks(
	copies: readonly CardCopy[],
	profile: ChannelProfile,
): readonly RenderedCardBlock[] {
	return renderBlocks(
		copies.map((copy) => ({ ...copy, spec: carrierSpec(copy.spec, profile) })),
		profile,
	);
}
function renderBlocks(
	copies: readonly CardCopy[],
	profile: ChannelProfile,
): readonly RenderedCardBlock[] {
	const blocks: RenderedCardBlock[] = [];
	for (const copy of copies) {
		const { shortId, outcome } = copy;
		const spec = copy.spec;
		const options = cardOptions(spec);
		const title = spec.presentation === "interaction" ? spec.view.title : spec.title;
		if (outcome) {
			blocks.push({
				shortId,
				text: `${title} · ${shortId}\n${outcome}`,
				buttons: [],
				outcome,
			});
			continue;
		}
		let description = cardPreviewText(spec);
		const available = Math.max(
			160,
			Math.floor(profile.maxLength / Math.max(1, copies.length)) -
				128 -
				options.reduce((n, o) => n + o.label.length + 6, 0),
		);
		if (
			description.length > available &&
			!(spec.presentation === "interaction" && spec.executive)
		) {
			const confirm = spec.presentation === "interaction" ? spec.view.confirm : undefined;
			const purchase = confirm?.purchase;
			const summary = confirm
				? [
						confirm.title,
						...(purchase
							? [
									`Merchant: ${purchase.merchant}`,
									`Total: ${purchase.total}`,
									...purchase.items.map((item) => `${item.quantity} × ${item.title}`),
								]
							: []),
						...confirm.fields.map((field) => `${field.label}: ${field.value}`),
					].join("\n")
				: [title, ...decisionDetails(spec)].join("\n");
			description = summary.length > available ? `${summary.slice(0, available - 1)}…` : summary;
		}
		const textLines: string[] = [`${description} · ${shortId}`];
		const buttons: RenderedCardButton[] = [];
		const numbered = options.map((o, i) => `${i + 1}. ${o.label}`);
		if (options.length > 0 && profile.buttons > 0) {
			for (const [i, o] of options.slice(0, profile.buttons).entries()) {
				const data = buttonData(shortId, i, spec, o);
				if (utf8Encoder.encode(data).byteLength > Math.min(64, profile.callbackBytes)) {
					throw new ChannelError({
						code: "invalid_argument",
						message: "Channel button exceeds callback byte limit",
					});
				}
				buttons.push({
					id: data,
					value: data,
					label: o.label,
					style: o.primary ? "primary" : "secondary",
				});
			}
			if (buttons.length < options.length) {
				textLines.push(numbered.join("\n"));
			}
		} else if (options.length > 0) {
			textLines.push(numbered.join("\n"));
		}

		if (mayReplyToCard(spec) && options.length === 0) {
			textLines.push(`Reply to this message with your answer to ${shortId}.`);
		}
		if (cardIdentity(spec).kind === "approval" && profile.buttons === 0) {
			textLines.push(`/approve ${shortId} · /deny ${shortId}`);
			if (
				spec.presentation === "interaction" &&
				options.some((option) => option.command === "always")
			) {
				const word = alwaysReplyWord(spec.interfaceLanguages ?? ["en"]);
				if (word) textLines.push(`Reply “${word}” to allow this from now on.`);
			}
		}
		blocks.push({
			shortId,
			text: textLines.join("\n"),
			buttons,
			...(spec.link ? { linkButton: { label: "Open in Hudson", url: spec.link } } : {}),
		});
	}
	return blocks;
}

export interface SuggestedReplyButton {
	readonly id: string;
	readonly label: string;
	readonly value: string;
}

function isSuggestedReplyToken(value: string): boolean {
	return SUGGESTED_REPLY_CARD_TOKEN_RE.test(value) || SUGGESTED_REPLY_LEGACY_TOKEN_RE.test(value);
}

export function buildSuggestedReplyButtons(
	suggestedReplies: readonly string[] | undefined,
	profile: Pick<ChannelProfile, "buttons" | "callbackBytes">,
	cardToken?: string,
): readonly SuggestedReplyButton[] {
	if (!suggestedReplies?.length) return [];
	const checked = validateSuggestedReplies({ options: suggestedReplies });
	if (!checked.ok) return [];
	const limit = Math.min(3, Math.max(0, Math.floor(profile.buttons)));
	if (limit <= 0) return [];
	const callbackLimit = profile.callbackBytes > 0 ? profile.callbackBytes : 64;
	const token =
		cardToken && cardToken.replace(/[^0-9a-z]/giu, "").length >= 6
			? cardToken
					.toLowerCase()
					.replace(/[^0-9a-z]/gu, "")
					.slice(0, 10)
			: hexEncode(randomBytes(4));
	return checked.options.slice(0, limit).map((option, index) => {
		const id = `sr:${index}`;
		const fitsDirect =
			!isSuggestedReplyToken(option) &&
			utf8Encoder.encode(`${id}:${option}`).byteLength <= callbackLimit;
		const value = fitsDirect ? option : `sr:${token}:${index}`;
		return { id, label: option, value };
	});
}

export function recordSuggestedRepliesInState(
	state: ChannelStateSnapshot,
	bindingId: string,
	conversationId: string,
	buttons: readonly SuggestedReplyButton[],
	now: number,
): void {
	const expiresAt = now + SUGGESTED_REPLY_TTL_MS;
	const grouped = new Map<string, Record<string, string>>();
	for (const button of buttons) {
		const match = SUGGESTED_REPLY_CARD_TOKEN_RE.exec(button.value);
		if (!match?.[1] || !match[2]) continue;
		const map = grouped.get(match[1]) ?? {};
		map[match[2]] = button.label;
		grouped.set(match[1], map);
	}
	for (const [token, entries] of grouped) {
		const key = `sr:card:${conversationKey(bindingId, conversationId)}:${token}`;
		state.suggestedReplyKv.set(key, {
			key,
			value: JSON.stringify(entries),
			expiresAt,
		});
	}
}

export function resolveSuggestedReplyInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	conversationId: string,
	rawValue: string,
	now: number,
): string | null {
	const match = SUGGESTED_REPLY_CARD_TOKEN_RE.exec(rawValue);
	if (!match?.[1] || !match[2]) return rawValue;
	const key = `sr:card:${conversationKey(bindingId, conversationId)}:${match[1]}`;
	const row = state.suggestedReplyKv.get(key);
	if (!row || (row.expiresAt !== null && row.expiresAt <= now)) return null;
	try {
		const parsed = JSON.parse(row.value) as Record<string, unknown>;
		const label = parsed[match[2]];
		return typeof label === "string" && label.length > 0 ? label : null;
	} catch {
		return null;
	}
}

function cardSpecAad(accountId: string, outboundId: string): Uint8Array<ArrayBuffer> {
	return canonicalBytes([accountId, "channel-card-spec", outboundId]);
}

function cardOutcomeAad(
	accountId: string,
	threadId: string,
	interactionId: string,
): Uint8Array<ArrayBuffer> {
	return canonicalBytes([accountId, "channel-card-outcome", threadId, interactionId]);
}

export function sealCardSpec(
	ingressKey: Uint8Array<ArrayBuffer> | CryptoKey,
	accountId: string,
	outboundId: string,
	spec: CardSpec,
): Effect.Effect<Uint8Array<ArrayBuffer>, ChannelError> {
	return sealObject({
		key: ingressKey,
		aad: cardSpecAad(accountId, outboundId),
		plaintext: canonicalBytes(spec),
	}).pipe(
		Effect.mapError((error) => new ChannelError({ code: "crypto_failed", message: error.message })),
	);
}

export function openCardSpec(
	ingressKey: Uint8Array<ArrayBuffer> | CryptoKey,
	accountId: string,
	row: StoredCardRecord,
): Effect.Effect<CardSpec, ChannelError> {
	if (!row.specSealed) {
		return Effect.fail(
			new ChannelError({ code: "card_closed", message: "Card payload is sealed/closed" }),
		);
	}
	return openObject({
		key: ingressKey,
		aad: cardSpecAad(accountId, row.outboundId),
		sealed: row.specSealed,
	}).pipe(
		Effect.mapError((error) => new ChannelError({ code: "crypto_failed", message: error.message })),
		Effect.map((bytes) => JSON.parse(utf8Decoder.decode(bytes)) as CardSpec),
	);
}

interface CasAnswerInput {
	readonly threadId: string;
	readonly interactionId: string;
	readonly revision: number;
	readonly answerId: string;
	readonly actor: string;
	readonly via: string;
	readonly resolution: CardResolutionPayload;
	readonly callDigest?: string;
	readonly allowAlwaysRuleKey?: string;
	readonly note?: string;
}

interface CasAnswerResult {
	readonly won: boolean;
	readonly winnerAnswerId: string;
	readonly outcome: string;
	readonly answeredBy: string;
	readonly answeredVia: string;
	readonly answeredAt: number;
	readonly grantedAlwaysRule: boolean;
}

interface CardRouteResult {
	readonly requestId: string;
	readonly state: "queued" | "sent" | "unavailable";
	readonly outboundIds: readonly string[];
	readonly copies: readonly {
		readonly bindingId: string;
		readonly conversationId: string;
		readonly outboundId: string;
		readonly shortId: string;
		readonly groupId?: string;
	}[];
}

export interface ChannelCardsService {
	readonly routeCard: (params: {
		readonly threadId: string;
		readonly requestId: string;
		readonly frame: RoutedCardFrame;
		readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
	}) => Effect.Effect<CardRouteResult, ChannelError | CarrierFailure>;
	readonly flushConfirmationGroup: (params: {
		readonly groupId: string;
		readonly adapter: ChannelAdapterService;
	}) => Effect.Effect<readonly string[], ChannelError | CarrierFailure>;
	readonly submitAuthoritativeAnswer: (
		input: CasAnswerInput,
		adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>,
	) => Effect.Effect<CasAnswerResult, ChannelError | CarrierFailure>;
	readonly resolveCardCopies: (params: {
		readonly threadId: string;
		readonly interactionId: string;
		readonly revision?: number;
		readonly outcome: string;
		readonly answeredBy: string;
		readonly answeredVia: string;
		readonly answeredAt?: number;
		readonly note?: string;
		readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
	}) => Effect.Effect<
		{ readonly edited: number; readonly followUps: number; readonly pendingRetries: number },
		ChannelError
	>;
	readonly retryPendingCardResolutions: (params: {
		readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
		readonly threadId?: string;
		readonly interactionId?: string;
	}) => Effect.Effect<{ readonly resolved: number; readonly stillPending: number }, ChannelError>;
}

interface ChannelCardsConfig {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
}

function formatOutcomeLabel(params: {
	readonly outcome: string;
	readonly answeredBy: string;
	readonly answeredVia: string;
	readonly answeredAt: number;
	readonly timezone: string;
	readonly note?: string;
}): string {
	if (params.outcome === "expired" || params.outcome === "approval_expired") {
		return "Not answered";
	}
	if (params.outcome === "cancelled") return "Withdrawn";
	const at = new Intl.DateTimeFormat("en-GB", {
		hour: "2-digit",
		minute: "2-digit",
		timeZone: params.timezone,
	}).format(params.answeredAt);
	const base = `${params.outcome} · ${params.answeredBy} · ${params.answeredVia} · ${at}`;
	return params.note ? `${base} · ${params.note}` : base;
}

function summarizeResolutionOutcome(resolution: CardResolutionPayload): string {
	switch (resolution.kind) {
		case "approval":
			return resolution.decision === "allow_once"
				? "Allowed"
				: resolution.decision === "allow_always"
					? "Allowed always"
					: "Denied";
		case "plan_review":
			return resolution.outcome === "approve"
				? "Approved"
				: resolution.outcome === "reject"
					? "Rejected"
					: "Changes requested";
		case "decision":
		case "question":
			return resolution.outcome === "answered" ? "Answered" : "Responded";
		case "elicitation":
			return "Submitted";
	}
}

export function makeChannelCards(
	storage: ChannelStorageService,
	config: ChannelCardsConfig,
): ChannelCardsService {
	const stageSingleCard = (params: {
		readonly state: ChannelStateSnapshot;
		readonly bindingId: string;
		readonly conversationId: string;
		readonly outboundId: string;
		readonly spec: CardSpec;
		readonly specSealed: Uint8Array<ArrayBuffer>;
		readonly digest: string;
		readonly now: number;
	}): StoredCardRecord => {
		const { state, bindingId, conversationId, outboundId, spec, specSealed, digest, now } = params;
		const id = cardIdentity(spec);
		const room = conversationKey(bindingId, conversationId);
		const previous = state.cards.get(outboundId);
		if (previous) {
			if (
				previous.digest !== digest ||
				previous.bindingId !== bindingId ||
				previous.conversationId !== room
			)
				throw new ChannelError({
					code: "idempotency_conflict",
					message: "Card copy already has different terms.",
				});
			return previous;
		}
		let salt = 0;
		const homeScope = spec.presentation === "interaction" ? spec.executive?.scope : spec.homeScope;
		const identity = JSON.stringify([homeScope, id.threadId, id.id]);
		let shortId = shortCardId(identity, salt);
		while (
			[...state.cards.values()].some(
				(c) =>
					c.bindingId === bindingId &&
					c.conversationId === room &&
					c.shortId === shortId &&
					(c.interactionId !== id.id || c.threadId !== id.threadId || c.homeScope !== homeScope),
			)
		) {
			salt += 1;
			shortId = shortCardId(identity, salt);
		}
		for (const existing of state.cards.values()) {
			if (
				existing.bindingId === bindingId &&
				existing.conversationId === room &&
				(existing.homeScope === undefined || existing.homeScope === homeScope) &&
				existing.threadId === id.threadId &&
				existing.interactionId === id.id &&
				existing.revision < id.revision &&
				existing.status === "open"
			) {
				state.cards.set(existing.outboundId, { ...existing, status: "superseded" });
			}
		}
		const record: StoredCardRecord = {
			...(homeScope ? { homeScope } : {}),
			outboundId,
			bindingId,
			conversationId: room,
			interactionId: id.id,
			threadId: id.threadId,
			revision: id.revision,
			kind: id.kind,
			shortId,
			digest,
			status: "open",
			platformMessageId: null,
			specSealed,
			expiresAt: id.expiresAt ?? null,
			createdAt: now,
		};
		state.cards.set(outboundId, record);

		const iKey = interactionKey(id.threadId, id.id);
		const auth = state.interactions.get(iKey);
		if (!auth || auth.revision < id.revision) {
			state.interactions.set(iKey, {
				threadId: id.threadId,
				interactionId: id.id,
				revision: id.revision,
				status: "open",
				callDigest: spec.presentation === "interaction" ? (spec.callDigest ?? null) : null,
				winnerAnswerId: null,
				outcome: null,
				answeredBy: null,
				answeredVia: null,
				answeredAt: null,
				grantedAlwaysRule: false,
			});
		}
		return record;
	};

	const performCardCopyResolution = (params: {
		readonly card: StoredCardRecord;
		readonly platform: ChannelPlatform;
		readonly room: string;
		readonly groupId: string | null;
		readonly revision: number;
		readonly label: string;
		readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
	}): Effect.Effect<"edited" | "followup" | "pending_retry", ChannelError> =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const resKey = cardCopyResolutionKey(params.card.outboundId, params.revision);
			const recordStatus = (status: "resolved" | "pending_retry", lastError: string | null) =>
				storage.transact((state) =>
					Effect.sync(() => {
						const prev = state.cardCopyResolutions.get(resKey);
						const rec: CardCopyResolutionRecord = {
							key: resKey,
							outboundId: params.card.outboundId,
							threadId: params.card.threadId,
							interactionId: params.card.interactionId,
							revision: params.revision,
							bindingId: params.card.bindingId,
							room: params.room,
							platform: params.platform,
							shortId: params.card.shortId,
							groupId: params.groupId,
							label: params.label,
							status,
							lastError,
							attempts: (prev?.attempts ?? 0) + 1,
							updatedAt: now,
						};
						state.cardCopyResolutions.set(resKey, rec);
					}),
				);

			const adapter = yield* params.adapterFor(params.card.bindingId);
			if (!adapter) {
				yield* recordStatus(
					"pending_retry",
					`No active adapter for binding ${params.card.bindingId}`,
				);
				return "pending_retry" as const;
			}
			const profile = channelProfile(params.platform);
			const resolvedText = `${params.label} · ${params.card.shortId}`;
			if (profile.supportsEdit && params.card.platformMessageId) {
				if (params.groupId) {
					const groupCards = yield* storage.read((state) => {
						const parts = [...state.confirmationParts.values()]
							.filter((p) => p.groupId === params.groupId)
							.sort((a, b) => a.seq - b.seq);
						return Effect.succeed(
							parts
								.map((p) => state.cards.get(p.outboundId))
								.filter((c): c is StoredCardRecord => Boolean(c)),
						);
					});
					const copies: CardCopy[] = [];
					for (const gc of groupCards) {
						const spec = yield* openCardSpec(config.ingressKey, config.accountId, gc);
						const gcOutcome = yield* storage.read((state) =>
							Effect.succeed(state.cardOutcomes.get(interactionKey(gc.threadId, gc.interactionId))),
						);
						let outcomeText: string | undefined;
						if (gcOutcome) {
							const opened = yield* openObject({
								key: config.ingressKey,
								aad: cardOutcomeAad(config.accountId, gc.threadId, gc.interactionId),
								sealed: gcOutcome.bodySealed,
							}).pipe(
								Effect.mapError(
									(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
								),
							);
							outcomeText = utf8Decoder.decode(opened);
						}
						copies.push({
							shortId: gc.shortId,
							spec,
							...(outcomeText ? { outcome: outcomeText } : {}),
						});
					}
					const blocks = renderChannelCardBlocks(copies, profile);
					const res = yield* Effect.result(
						adapter.perform({
							kind: "cards",
							bindingId: params.card.bindingId,
							generation: adapter.generation,
							conversation: params.room,
							cause: `resolve:${params.groupId}:${params.revision}`,
							copies: blocks,
							notice: "",
							messageId: params.card.platformMessageId,
						}),
					);
					if (res._tag === "Failure") {
						yield* recordStatus("pending_retry", res.failure.message);
						return "pending_retry" as const;
					}
					yield* recordStatus("resolved", null);
					return "edited" as const;
				}
				// invariant(AD-32): resolving an editable card edits in place and strips interactive buttons
				const res = yield* Effect.result(
					adapter.perform({
						kind: "edit",
						bindingId: params.card.bindingId,
						generation: adapter.generation,
						conversation: params.room,
						cause: `resolve:${params.card.outboundId}`,
						id: params.card.platformMessageId,
						markdown: resolvedText,
						stripButtons: true,
					}),
				);
				if (res._tag === "Failure") {
					yield* recordStatus("pending_retry", res.failure.message);
					return "pending_retry" as const;
				}
				yield* recordStatus("resolved", null);
				return "edited" as const;
			}
			// invariant(AD-32): noneditable carriers (WhatsApp, iMessage) receive a resolution follow-up post
			const res = yield* Effect.result(
				adapter.perform({
					kind: "post",
					bindingId: params.card.bindingId,
					generation: adapter.generation,
					conversation: params.room,
					cause: `resolve-followup:${params.card.outboundId}`,
					markdown: resolvedText,
					files: [],
				}),
			);
			if (res._tag === "Failure") {
				yield* recordStatus("pending_retry", res.failure.message);
				return "pending_retry" as const;
			}
			yield* recordStatus("resolved", null);
			return "followup" as const;
		});

	const resolveCardCopies: ChannelCardsService["resolveCardCopies"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const answeredAt = params.answeredAt ?? now;
			const timezone = yield* storage.read((state) => Effect.succeed(state.notifyPrefs.timezone));
			const label = formatOutcomeLabel({
				outcome: params.outcome,
				answeredBy: params.answeredBy,
				answeredVia: params.answeredVia,
				answeredAt,
				timezone,
				...(params.note ? { note: params.note } : {}),
			});
			const revision = params.revision ?? Number.MAX_SAFE_INTEGER;
			const sealedOutcome = yield* sealObject({
				key: config.ingressKey,
				aad: cardOutcomeAad(config.accountId, params.threadId, params.interactionId),
				plaintext: toOwnedBytes(utf8Encoder.encode(label)),
			}).pipe(
				Effect.mapError(
					(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
				),
			);

			const affected = yield* storage.transact((state) =>
				Effect.sync(() => {
					const oKey = interactionKey(params.threadId, params.interactionId);
					const prevOutcome = state.cardOutcomes.get(oKey);
					if (!prevOutcome || revision > prevOutcome.revision) {
						state.cardOutcomes.set(oKey, {
							threadId: params.threadId,
							interactionId: params.interactionId,
							revision,
							bodySealed: sealedOutcome,
						});
					}
					const rows = [...state.cards.values()].filter(
						(c) =>
							c.threadId === params.threadId &&
							c.interactionId === params.interactionId &&
							(params.revision === undefined || c.revision <= params.revision),
					);
					const toUpdate: {
						readonly card: StoredCardRecord;
						readonly platform: ChannelPlatform;
						readonly room: string;
						readonly groupId: string | null;
					}[] = [];
					for (const card of rows) {
						const binding = state.bindings.get(card.bindingId);
						if (!binding) continue;
						if (card.status === "open" || card.status === "superseded") {
							state.cards.set(card.outboundId, { ...card, status: "resolved" });
							const part = state.confirmationParts.get(card.outboundId);
							if (part) {
								const group = state.confirmationGroups.get(part.groupId);
								if (group) {
									state.confirmationGroups.set(group.id, {
										...group,
										revision: group.revision + 1,
									});
								}
							}
						}
						const part = state.confirmationParts.get(card.outboundId);
						const room = (JSON.parse(card.conversationId) as [string, string])[1];
						toUpdate.push({
							card,
							platform: binding.platform,
							room,
							groupId: part ? part.groupId : null,
						});
					}
					for (const [aid, job] of state.cardAnswers) {
						if (
							job.threadId === params.threadId &&
							job.interactionId === params.interactionId &&
							job.revision <= revision
						) {
							state.cardAnswers.delete(aid);
						}
					}
					return toUpdate;
				}),
			);

			let edited = 0;
			let followUps = 0;
			let pendingRetries = 0;
			const processedGroups = new Set<string>();

			// invariant(AD-32): resolve all carrier copies fault-tolerantly; one failing carrier records pending_retry and never aborts siblings
			for (const item of affected) {
				if (
					item.groupId &&
					channelProfile(item.platform).supportsEdit &&
					item.card.platformMessageId
				) {
					if (processedGroups.has(item.groupId)) continue;
					processedGroups.add(item.groupId);
				}
				const outcome = yield* performCardCopyResolution({
					card: item.card,
					platform: item.platform,
					room: item.room,
					groupId: item.groupId,
					revision,
					label,
					adapterFor: params.adapterFor,
				});
				if (outcome === "edited") edited += 1;
				else if (outcome === "followup") followUps += 1;
				else pendingRetries += 1;
			}

			return { edited, followUps, pendingRetries };
		});

	const retryPendingCardResolutions: ChannelCardsService["retryPendingCardResolutions"] = (
		params,
	) =>
		Effect.gen(function* () {
			const pending = yield* storage.read((state) => {
				const out: {
					readonly record: CardCopyResolutionRecord;
					readonly card: StoredCardRecord;
				}[] = [];
				for (const rec of state.cardCopyResolutions.values()) {
					if (rec.status !== "pending_retry") continue;
					if (params.threadId && rec.threadId !== params.threadId) continue;
					if (params.interactionId && rec.interactionId !== params.interactionId) continue;
					const card = state.cards.get(rec.outboundId);
					if (card) out.push({ record: rec, card });
				}
				return Effect.succeed(out);
			});

			let resolved = 0;
			let stillPending = 0;
			for (const entry of pending) {
				const outcome = yield* performCardCopyResolution({
					card: entry.card,
					platform: entry.record.platform as ChannelPlatform,
					room: entry.record.room,
					groupId: entry.record.groupId,
					revision: entry.record.revision,
					label: entry.record.label,
					adapterFor: params.adapterFor,
				});
				if (outcome === "pending_retry") stillPending += 1;
				else resolved += 1;
			}
			return { resolved, stillPending };
		});

	const routeCard: ChannelCardsService["routeCard"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const { threadId, requestId, frame } = params;

			if (frame.t === "card.resolve") {
				yield* resolveCardCopies({
					threadId,
					interactionId: frame.interactionId,
					...(frame.revision !== undefined ? { revision: frame.revision } : {}),
					outcome: frame.outcome,
					answeredBy: frame.answeredBy,
					answeredVia: frame.answeredVia,
					...(frame.answeredAt !== undefined ? { answeredAt: frame.answeredAt } : {}),
					...(frame.note !== undefined ? { note: frame.note } : {}),
					adapterFor: params.adapterFor,
				});
				return { requestId, state: "sent", outboundIds: [], copies: [] };
			}

			const id = cardIdentity(frame.card);
			if (id.threadId !== threadId) {
				return yield* Effect.fail(
					new ChannelError({
						code: "invalid_argument",
						message: "Channel card belongs to another thread",
					}),
				);
			}

			const digest = hexEncode(sha256(canonicalBytes(frame)));
			const recipients = yield* storage.transact((state) =>
				Effect.gen(function* () {
					const rKey = cardRouteKey(threadId, requestId);
					const saved = state.cardRoutes.get(rKey);
					if (saved) {
						if (saved.digest !== digest) {
							return yield* Effect.fail(
								new ChannelError({
									code: "idempotency_conflict",
									message: "Card request ID already belongs to different content",
								}),
							);
						}
						return JSON.parse(saved.recipientsJson) as readonly {
							readonly bindingId: string;
							readonly outboundId: string;
							readonly recipient?: string;
							readonly conversationId?: string;
						}[];
					}

					const allPaired = id.kind === "approval" || frame.card.presentation === "link";
					let chosen: {
						readonly bindingId: string;
						readonly outboundId: string;
						readonly recipient?: string;
						readonly conversationId?: string;
					}[];

					if (frame.t === "card.owner" || allPaired) {
						const owners = [...state.identities.values()]
							.filter((ident) => {
								const b = state.bindings.get(ident.bindingId);
								return (
									ident.principalKind === "owner" &&
									b?.status === "active" &&
									(frame.t !== "card.owner" ||
										!frame.bindingId ||
										frame.bindingId === ident.bindingId)
								);
							})
							.sort((a, b) => b.linkedAt - a.linkedAt || a.bindingId.localeCompare(b.bindingId));
						const selected = allPaired ? owners : owners.slice(0, 1);
						chosen = selected.map((owner, idx) => ({
							bindingId: owner.bindingId,
							recipient: owner.platformUserId,
							outboundId: `out_${encodeUlidAt(now + idx)}`,
						}));
					} else {
						const bindingId =
							frame.bindingId ??
							[...state.conversations.values()].find(
								(c) =>
									c.conversationId === frame.conversationId ||
									c.conversationId === conversationKey(c.bindingId, frame.conversationId),
							)?.bindingId;
						chosen = bindingId
							? [
									{
										bindingId,
										conversationId: frame.conversationId,
										outboundId: frame.outboundId,
									},
								]
							: [];
					}

					if (chosen.length > 0) {
						state.cardRoutes.set(rKey, {
							threadId,
							requestId,
							digest,
							recipientsJson: JSON.stringify(chosen),
						});
					}
					return chosen;
				}),
			);

			if (recipients.length === 0) {
				return { requestId, state: "unavailable", outboundIds: [], copies: [] };
			}

			const outboundIds: string[] = [];
			const copiesOut: {
				readonly bindingId: string;
				readonly conversationId: string;
				readonly outboundId: string;
				readonly shortId: string;
				readonly groupId?: string;
			}[] = [];
			let queued = false;

			for (const target of recipients) {
				const adapter = yield* params.adapterFor(target.bindingId);
				if (!adapter) continue;
				let room = target.conversationId;
				if (!room && target.recipient) {
					const dm = yield* adapter.perform({
						kind: "openDM",
						bindingId: target.bindingId,
						generation: adapter.generation,
						userId: target.recipient,
					});
					if (dm.kind === "room" && dm.room) room = dm.room;
				}
				if (!room) continue;

				const wireCard = carrierSpec(frame.card, adapter.profile);
				const sealedSpec = yield* sealCardSpec(
					config.ingressKey,
					config.accountId,
					target.outboundId,
					wireCard,
				);

				if (id.kind === "approval") {
					const staged = yield* storage.transact((state) =>
						Effect.sync(() => {
							const binding = state.bindings.get(target.bindingId);
							if (binding?.status !== "active") return null;
							let group = [...state.confirmationGroups.values()].find(
								(g) =>
									g.threadId === id.threadId &&
									g.bindingId === target.bindingId &&
									g.room === room &&
									g.dueAt > now,
							);
							if (!group) {
								group = {
									id: `out_${encodeUlidAt(now)}`,
									threadId: id.threadId,
									bindingId: target.bindingId,
									room,
									platform: binding.platform,
									dueAt: now + CONFIRMATION_GROUP_WINDOW_MS,
									revision: 0,
								};
								state.confirmationGroups.set(group.id, group);
							}
							const card = stageSingleCard({
								state,
								bindingId: target.bindingId,
								conversationId: room,
								outboundId: target.outboundId,
								spec: wireCard,
								specSealed: sealedSpec,
								digest,
								now,
							});
							if (!state.confirmationParts.has(target.outboundId)) {
								state.confirmationPartSeq += 1;
								state.confirmationParts.set(target.outboundId, {
									outboundId: target.outboundId,
									groupId: group.id,
									digest,
									seq: state.confirmationPartSeq,
								});
							}
							return { card, group };
						}),
					);
					if (staged) {
						outboundIds.push(staged.group.id);
						copiesOut.push({
							bindingId: target.bindingId,
							conversationId: room,
							outboundId: staged.card.outboundId,
							shortId: staged.card.shortId,
							groupId: staged.group.id,
						});
						queued = true;
					}
				} else {
					const card = yield* storage.transact((state) =>
						Effect.sync(() =>
							stageSingleCard({
								state,
								bindingId: target.bindingId,
								conversationId: room,
								outboundId: target.outboundId,
								spec: wireCard,
								specSealed: sealedSpec,
								digest,
								now,
							}),
						),
					);
					if (card.platformMessageId || card.status !== "open") {
						outboundIds.push(target.outboundId);
						copiesOut.push({
							bindingId: target.bindingId,
							conversationId: room,
							outboundId: card.outboundId,
							shortId: card.shortId,
						});
						continue;
					}
					const blocks = renderChannelCardBlocks(
						[{ shortId: card.shortId, spec: wireCard }],
						adapter.profile,
					);
					const sent = yield* adapter.perform({
						kind: "cards",
						bindingId: target.bindingId,
						generation: adapter.generation,
						conversation: room,
						cause: target.outboundId,
						copies: blocks,
						notice: "",
					});
					const platformMessageId = sent.kind === "sent" ? (sent.ids[0] ?? null) : null;
					yield* storage.transact((state) =>
						Effect.sync(() => {
							const row = state.cards.get(card.outboundId);
							if (row) state.cards.set(card.outboundId, { ...row, platformMessageId });
						}),
					);
					outboundIds.push(target.outboundId);
					copiesOut.push({
						bindingId: target.bindingId,
						conversationId: room,
						outboundId: card.outboundId,
						shortId: card.shortId,
					});
				}
			}

			return {
				requestId,
				state: outboundIds.length === 0 ? "unavailable" : queued ? "queued" : "sent",
				outboundIds,
				copies: copiesOut,
			};
		});

	const flushConfirmationGroup: ChannelCardsService["flushConfirmationGroup"] = (params) =>
		Effect.gen(function* () {
			const groupData = yield* storage.read((state) => {
				const group = state.confirmationGroups.get(params.groupId);
				if (!group) return Effect.succeed(null);
				const parts = [...state.confirmationParts.values()]
					.filter((p) => p.groupId === group.id)
					.sort((a, b) => a.seq - b.seq);
				const cards = parts
					.map((p) => state.cards.get(p.outboundId))
					.filter((c): c is StoredCardRecord => Boolean(c));
				return Effect.succeed({ group, cards });
			});
			if (!groupData || groupData.cards.length === 0) {
				return yield* Effect.fail(
					new ChannelError({
						code: "card_not_found",
						message: `Confirmation group ${params.groupId} has no cards`,
					}),
				);
			}
			const copies: CardCopy[] = [];
			for (const card of groupData.cards) {
				const spec = yield* openCardSpec(config.ingressKey, config.accountId, card);
				copies.push({ shortId: card.shortId, spec });
			}
			const blocks = renderChannelCardBlocks(copies, params.adapter.profile);
			const res = yield* params.adapter.perform({
				kind: "cards",
				bindingId: groupData.group.bindingId,
				generation: params.adapter.generation,
				conversation: groupData.group.room,
				cause: groupData.group.id,
				copies: blocks,
				notice: "",
			});
			const ids = res.kind === "sent" ? res.ids : [];
			const platformMessageId = ids[0] ?? null;
			yield* storage.transact((state) =>
				Effect.sync(() => {
					for (const card of groupData.cards) {
						const row = state.cards.get(card.outboundId);
						if (row) state.cards.set(card.outboundId, { ...row, platformMessageId });
					}
				}),
			);
			return ids;
		});

	const submitAuthoritativeAnswer: ChannelCardsService["submitAuthoritativeAnswer"] = (
		input,
		adapterFor,
	) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const cas = yield* storage.transact((state) =>
				Effect.gen(function* () {
					const key = interactionKey(input.threadId, input.interactionId);
					const existing = state.interactions.get(key);
					if (!existing) {
						return yield* Effect.fail(
							new ChannelError({
								code: "card_not_found",
								message: `Unknown interaction ${input.interactionId}`,
							}),
						);
					}
					// invariant(AD-32): single-winner CAS across concurrent channels returns the existing winner on race
					if (existing.status === "resolved") {
						return {
							won: false,
							winnerAnswerId: existing.winnerAnswerId ?? input.answerId,
							outcome: existing.outcome ?? "Resolved",
							answeredBy: existing.answeredBy ?? "owner",
							answeredVia: existing.answeredVia ?? "hudson",
							answeredAt: existing.answeredAt ?? now,
							grantedAlwaysRule: existing.grantedAlwaysRule,
						} satisfies CasAnswerResult;
					}
					if (existing.revision !== input.revision) {
						return yield* Effect.fail(
							new ChannelError({
								code: "cas_conflict",
								message: `Interaction revision mismatch: expected ${existing.revision}, got ${input.revision}`,
							}),
						);
					}
					if (
						input.resolution.kind === "approval" &&
						existing.callDigest &&
						input.callDigest !== existing.callDigest
					) {
						return yield* Effect.fail(
							new ChannelError({
								code: "card_invalid_selection",
								message: "Approval callDigest does not match staged preview",
							}),
						);
					}
					const outcome = summarizeResolutionOutcome(input.resolution);
					const grantAlways =
						input.resolution.kind === "approval" &&
						input.resolution.decision === "allow_always" &&
						Boolean(input.allowAlwaysRuleKey);
					if (grantAlways && input.allowAlwaysRuleKey) {
						state.grantedAlwaysRules.add(input.allowAlwaysRuleKey);
					}
					state.interactions.set(key, {
						...existing,
						status: "resolved",
						winnerAnswerId: input.answerId,
						outcome,
						answeredBy: input.actor,
						answeredVia: input.via,
						answeredAt: now,
						grantedAlwaysRule: grantAlways,
					});
					return {
						won: true,
						winnerAnswerId: input.answerId,
						outcome,
						answeredBy: input.actor,
						answeredVia: input.via,
						answeredAt: now,
						grantedAlwaysRule: grantAlways,
					} satisfies CasAnswerResult;
				}),
			);

			if (cas.won) {
				yield* resolveCardCopies({
					threadId: input.threadId,
					interactionId: input.interactionId,
					revision: input.revision,
					outcome: cas.outcome,
					answeredBy: cas.answeredBy,
					answeredVia: cas.answeredVia,
					answeredAt: cas.answeredAt,
					...(input.note ? { note: input.note } : {}),
					adapterFor,
				});
			}

			return cas;
		});

	return {
		routeCard,
		flushConfirmationGroup,
		submitAuthoritativeAnswer,
		resolveCardCopies,
		retryPendingCardResolutions,
	};
}
