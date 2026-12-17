import type { BpPageFact } from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";

const PAGE_FACT_LABELS = {
	en: {
		pay: ["pay", "pay now", "place order", "buy now", "confirm payment", "apple pay", "google pay"],
		paymentField: ["card number", "credit card number", "payment method"],
		send: ["send", "send message", "send email"],
		to: ["to", "recipient"],
		merchant: ["merchant", "seller"],
		total: ["total", "order total", "grand total"],
	},
	fr: {
		pay: ["payer", "commander", "confirmer le paiement"],
		paymentField: ["numéro de carte", "mode de paiement"],
		send: ["envoyer", "envoyer le message"],
		to: ["à", "destinataire"],
		merchant: ["marchand", "vendeur"],
		total: ["total", "montant total"],
	},
	de: {
		pay: ["bezahlen", "jetzt bezahlen", "zahlungspflichtig bestellen"],
		paymentField: ["kartennummer", "zahlungsmethode"],
		send: ["senden", "nachricht senden"],
		to: ["an", "empfänger"],
		merchant: ["händler", "verkäufer"],
		total: ["gesamt", "gesamtbetrag"],
	},
	nl: {
		pay: ["betalen", "nu betalen", "bestelling plaatsen"],
		paymentField: ["kaartnummer", "betaalmethode"],
		send: ["verzenden", "bericht versturen"],
		to: ["aan", "ontvanger"],
		merchant: ["winkel", "verkoper"],
		total: ["totaal", "totaalbedrag"],
	},
	es: {
		pay: ["pagar", "pagar ahora", "realizar pedido"],
		paymentField: ["número de tarjeta", "método de pago"],
		send: ["enviar", "enviar mensaje"],
		to: ["para", "destinatario"],
		merchant: ["comercio", "vendedor"],
		total: ["total", "importe total"],
	},
} as const;

export interface PageEvidence {
	readonly controls: readonly string[];
	readonly fields: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
	readonly channel?: "email" | "messenger";
}

export interface PageFactApproval {
	readonly token: string;
	readonly resumeToken: string;
	readonly threadId: string;
	readonly tabId: string;
	readonly session: string;
	readonly callId: string;
	readonly stepIndex: number;
	readonly fact: BpPageFact;
	readonly expectedFactDigest: string;
	readonly expiresAt: number;
	readonly actionKey?: string;
	readonly binaryResumeToken?: string;
}

type PreSubmitGuardDecision =
	| { readonly kind: "allow"; readonly fact?: BpPageFact }
	| {
			readonly kind: "guard";
			readonly fact: BpPageFact;
			readonly previous?: BpPageFact;
			readonly resumeToken: string;
	  }
	| {
			readonly kind: "failed";
			readonly reason: "recipient_changed" | "fact_vanished" | "unparseable_total";
			readonly message: string;
	  };

interface LocaleFormatMeta {
	readonly decimal: string | undefined;
	readonly group: string | undefined;
	readonly fraction: number;
}

const SUPPORTED_CURRENCIES = new Set<string>(Intl.supportedValuesOf("currency"));
const LOCALE_FORMAT_CACHE = new Map<string, LocaleFormatMeta>();

const ZERO_COMMITMENT_PATTERN =
	/^(?:free|free rsvp|no charge|complimentary|included(?: in (?:your )?(?:membership|pass|plan))?|(?:[$€£]\s*)?0(?:[.,]00)?(?:\s*[A-Z]{3})?|[A-Z]{3}\s*0(?:[.,]00)?|\d+\s+(?:class\s+)?credits?(?:\s+from\s+.+)?)$/iu;

const SUBMIT_KEY_PATTERN =
	/^(?:(?:Control|Ctrl|Meta|Cmd|Command|Alt|Option|Shift)\+)*(?:Enter|Return|NumpadEnter|Space|Spacebar)$/iu;

const SUBMIT_WHITESPACE_MODIFIER_PATTERN =
	/^(?:(?:Control|Ctrl|Meta|Cmd|Command|Alt|Option|Shift)\+)+(?: |\n|\r|\r\n)$/iu;

const SUBMIT_ELEMENT_PATTERN =
	/\b(?:submit|pay|payer|bezahlen|betalen|pagar|checkout|order|buy|purchase|confirm|send|envoyer|senden|verzenden|enviar)\b/iu;

const SUBMIT_LINE_PATTERN =
	/^(?:submit|click|dblclick|drag|eval|execute|webmcp)\b|^press\s+(?:(?:(?:Control|Ctrl|Meta|Cmd|Command|Alt|Option|Shift)\+)*(?:Enter|Return|NumpadEnter|Space|Spacebar)\s*$|(?:"\s+"|'\s+'| |\n|\r))|^find\s+.+\s+(?:click|dblclick)\s*$|^dialog(?:\s+accept|\s*$)|^(?:fill|type)\b.*(?:--submit|\bsubmit\s*=\s*true)\b/iu;

function isSubmitKeyValue(raw: string): boolean {
	if (raw === " " || raw === "\n" || raw === "\r" || raw === "\r\n") {
		return true;
	}
	if (SUBMIT_WHITESPACE_MODIFIER_PATTERN.test(raw)) {
		return true;
	}
	return SUBMIT_KEY_PATTERN.test(raw.trim());
}

function targetMentionsSubmitElement(value: unknown): boolean {
	if (typeof value === "string") {
		return SUBMIT_ELEMENT_PATTERN.test(value);
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) {
			if (typeof item === "string" && SUBMIT_ELEMENT_PATTERN.test(item)) {
				return true;
			}
		}
	}
	return false;
}

function normalizeLabel(value: string): string {
	return value.normalize("NFKC").trim().toLowerCase();
}

function getLocaleFormat(language: string, currency: string): LocaleFormatMeta {
	const key = `${language}:${currency}`;
	const cached = LOCALE_FORMAT_CACHE.get(key);
	if (cached) return cached;
	const fmt = new Intl.NumberFormat(language, { style: "currency", currency });
	const fraction = fmt.resolvedOptions().maximumFractionDigits ?? 0;
	const parts = fmt.formatToParts(1234.5);
	const decimal = parts.find((p) => p.type === "decimal")?.value;
	const group = parts.find((p) => p.type === "group")?.value;
	const meta: LocaleFormatMeta = { decimal, group, fraction };
	LOCALE_FORMAT_CACHE.set(key, meta);
	return meta;
}

function parseZeroCostTotal(
	totalText: string | undefined,
	paymentFieldPresent: boolean,
): { readonly minor: number; readonly currency: string } | undefined {
	const text = totalText?.normalize("NFKC").trim();
	if (!text || paymentFieldPresent || !ZERO_COMMITMENT_PATTERN.test(text)) return undefined;
	const code = /\b([A-Z]{3})\b/u.exec(text)?.[1];
	const currency =
		code && SUPPORTED_CURRENCIES.has(code)
			? code
			: text.includes("€")
				? "EUR"
				: text.includes("£")
					? "GBP"
					: text.includes("$")
						? "USD"
						: "XXX";
	return { minor: 0, currency };
}

export function parseLocaleAmount(
	text: string,
	language: string,
): { readonly minor: number; readonly currency: string } | undefined {
	const price = text
		.trim()
		.replace(/^\$\s*/u, "USD ")
		.replace(/^€\s*/u, "EUR ")
		.replace(/\s*€$/u, " EUR")
		.replace(/^£\s*/u, "GBP ");
	const match = /^(?:([A-Z]{3})\s+([\d.,\s]+)|([\d.,\s]+)\s*([A-Z]{3}))$/u.exec(price);
	if (!match) return undefined;
	const currency = match[1] ?? match[4];
	const rawValue = match[2] ?? match[3];
	if (!currency || !rawValue || !SUPPORTED_CURRENCIES.has(currency)) return undefined;
	const { decimal, group, fraction } = getLocaleFormat(language, currency);
	const chunks = decimal ? rawValue.trim().split(decimal) : [rawValue.trim()];
	if (chunks.length > 2) return undefined;
	const integer = chunks[0] ?? "";
	const digits = chunks[1] ?? "";
	const segments = group
		? integer.replace(/[\u00a0\u202f ]/gu, " ").split(group.replace(/[\u00a0\u202f]/gu, " "))
		: [integer];
	if (
		!/^\d+$/u.test(segments[0] ?? "") ||
		(segments.length > 1 && (segments[0]?.length ?? 0) > 3) ||
		segments.slice(1).some((s) => !/^\d{3}$/u.test(s)) ||
		!/^\d*$/u.test(digits) ||
		digits.length > fraction
	) {
		return undefined;
	}
	const minor = Number(segments.join("") + digits.padEnd(fraction, "0"));
	return Number.isSafeInteger(minor) ? { minor, currency } : undefined;
}

interface ParsedCheckoutGuardFact {
	readonly validCheckoutKind: boolean;
	readonly totalMinor?: number;
	readonly currency?: string;
	readonly currencyConflict: boolean;
}

export function normalizeCurrencyCode(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed.toUpperCase() : undefined;
}

export function parseCheckoutGuardFact(raw: unknown): ParsedCheckoutGuardFact {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { validCheckoutKind: false, currencyConflict: false };
	}
	const obj = raw as Record<string, unknown>;
	const validCheckoutKind = obj.kind === undefined || obj.kind === "checkout";
	const totalObj =
		typeof obj.total === "object" && obj.total !== null && !Array.isArray(obj.total)
			? (obj.total as Record<string, unknown>)
			: undefined;
	const totalMinor =
		typeof obj.total === "number"
			? obj.total
			: totalObj && typeof totalObj.minor === "number"
				? totalObj.minor
				: undefined;
	const topCurrency = normalizeCurrencyCode(obj.currency);
	const nestedCurrency = totalObj ? normalizeCurrencyCode(totalObj.currency) : undefined;
	const currencyConflict =
		topCurrency !== undefined && nestedCurrency !== undefined && topCurrency !== nestedCurrency;
	const currency = currencyConflict ? undefined : (nestedCurrency ?? topCurrency);
	return {
		validCheckoutKind,
		...(totalMinor !== undefined ? { totalMinor } : {}),
		...(currency !== undefined ? { currency } : {}),
		currencyConflict,
	};
}

export function extractPageFact(evidence: PageEvidence): BpPageFact | undefined {
	const controls = new Set<string>();
	for (let i = 0; i < evidence.controls.length; i++) {
		const c = evidence.controls[i];
		if (c !== undefined) controls.add(normalizeLabel(c));
	}
	const fields = new Map<string, string>();
	if (evidence.fields instanceof Map) {
		for (const [k, v] of evidence.fields) {
			fields.set(normalizeLabel(k), v);
		}
	} else {
		for (const [k, v] of Object.entries(evidence.fields)) {
			fields.set(normalizeLabel(k), v);
		}
	}

	const lookupField = (names: readonly string[]): string | undefined => {
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			if (name === undefined) continue;
			const val = fields.get(name)?.trim();
			if (val) return val;
		}
		return undefined;
	};

	for (const [language, labels] of Object.entries(PAGE_FACT_LABELS)) {
		const hasPayControl = labels.pay.some((name) => controls.has(name));
		const hasPaymentField = labels.paymentField.some((name) => fields.has(name));
		if (hasPayControl || hasPaymentField) {
			const merchant = lookupField([...labels.merchant, "merchant"]);
			const totalText = lookupField([...labels.total, "total"]);
			const zero = parseZeroCostTotal(totalText, hasPaymentField);
			const total = zero ?? (totalText ? parseLocaleAmount(totalText, language) : undefined);
			return {
				kind: "checkout",
				...(merchant !== undefined ? { merchant } : {}),
				...(total !== undefined ? { total } : {}),
				...(hasPaymentField ? { paymentFormPresent: true } : {}),
				...(zero !== undefined ? { zeroCostCommitment: true } : {}),
			};
		}
		if (labels.send.some((name) => controls.has(name))) {
			const recipient = lookupField([...labels.to, "recipient"]);
			if (recipient) {
				const channelKind =
					evidence.channel ?? (/^[^\s@<>]+@[^\s@<>]+$/u.test(recipient) ? "email" : undefined);
				if (channelKind) {
					return { kind: "compose", recipient, channelKind };
				}
			}
		}
	}
	return undefined;
}

export function isSubmitLikeCommand(line: string): boolean {
	if (SUBMIT_LINE_PATTERN.test(line.trimStart())) return true;
	if (/^press(?:\s|$)/iu.test(line.trimStart())) {
		const rawRest = line.trimStart().slice(5);
		if (rawRest.length > 0) {
			const argPart = rawRest.startsWith(" ") ? rawRest.slice(1) : rawRest;
			if (
				argPart === " " ||
				argPart === "\n" ||
				argPart === "\r" ||
				argPart.includes("\n") ||
				argPart.includes("\r")
			) {
				return true;
			}
		}
	}
	return false;
}

export function isSubmitLikeTool(tool: string, args?: Readonly<Record<string, unknown>>): boolean {
	if (
		tool === "click" ||
		tool === "dblclick" ||
		tool === "drag" ||
		tool === "submit" ||
		tool === "eval" ||
		tool === "execute" ||
		tool === "webmcp"
	) {
		return true;
	}
	if (tool === "press") {
		if (typeof args?.key === "string" && isSubmitKeyValue(args.key)) {
			return true;
		}
		if (Array.isArray(args?.key)) {
			for (const entry of args.key) {
				if (typeof entry === "string" && isSubmitKeyValue(entry)) {
					return true;
				}
			}
		}
		if (Array.isArray(args?.keys)) {
			for (const entry of args.keys) {
				if (typeof entry === "string" && isSubmitKeyValue(entry)) {
					return true;
				}
			}
		}
		if (typeof args?.combo === "string" && isSubmitKeyValue(args.combo)) {
			return true;
		}
		return false;
	}
	if (tool === "fill" || tool === "type") {
		if (args?.submit === true) return true;
		if (tool === "fill" && Array.isArray(args?.fields)) {
			for (const field of args.fields) {
				if (field && typeof field === "object" && (field as { submit?: unknown }).submit === true) {
					return true;
				}
			}
		}
		if (tool === "type") {
			if (
				typeof args?.text === "string" &&
				(args.text.includes("\n") || args.text.includes("\r") || args.text.includes(" "))
			) {
				return true;
			}
			if (
				targetMentionsSubmitElement(args?.selector) ||
				targetMentionsSubmitElement(args?.target) ||
				targetMentionsSubmitElement(args?.ref) ||
				targetMentionsSubmitElement(args?.label)
			) {
				return true;
			}
		}
		return false;
	}
	if (tool === "dialog") {
		if (args?.action === "dismiss" || args?.accept === false) return false;
		return true;
	}
	return false;
}

export function computeFactDigest(fact: BpPageFact): string {
	return sha256Hex(canonicalJson(fact));
}

export function computeResumeToken(
	session: string,
	callId: string,
	stepIndex: number,
	fact: BpPageFact,
	nonce?: string,
): string {
	return sha256Hex(
		canonicalJson(
			nonce !== undefined
				? { session, callId, stepIndex, fact, nonce }
				: { session, callId, stepIndex, fact },
		),
	);
}

export function evaluatePreSubmitGuard(options: {
	readonly session: string;
	readonly callId: string;
	readonly stepIndex: number;
	readonly evidence: PageEvidence;
	readonly approved?: PageFactApproval;
	readonly threadId?: string;
	readonly nowMs?: number;
	readonly actionKey?: string;
	readonly nonce?: string;
}): PreSubmitGuardDecision {
	const observed = extractPageFact(options.evidence);
	if (
		observed &&
		observed.kind === "checkout" &&
		observed.total === undefined &&
		observed.zeroCostCommitment !== true
	) {
		return {
			kind: "failed",
			reason: "unparseable_total",
			message:
				"Checkout page total could not be parsed; submit blocked until owner confirms manually.",
		};
	}
	const approvalMatchesBinding =
		options.approved !== undefined &&
		options.approved.stepIndex === options.stepIndex &&
		options.approved.tabId === options.session &&
		options.approved.callId === options.callId &&
		(options.threadId === undefined || options.approved.threadId === options.threadId) &&
		(options.nowMs === undefined || options.nowMs <= options.approved.expiresAt) &&
		(options.actionKey === undefined ||
			options.approved.actionKey === undefined ||
			options.approved.actionKey === options.actionKey);
	if (approvalMatchesBinding && options.approved) {
		if (!observed) {
			return {
				kind: "failed",
				reason: "fact_vanished",
				message:
					"The payment or compose target is no longer present after confirmation. Inspect the page before retrying.",
			};
		}
		const same =
			computeFactDigest(observed) === options.approved.expectedFactDigest &&
			canonicalJson(observed) === canonicalJson(options.approved.fact);
		if (same) {
			return { kind: "allow", fact: observed };
		}
		if (observed.kind === "checkout" && options.approved.fact.kind === "checkout") {
			return {
				kind: "guard",
				fact: observed,
				previous: options.approved.fact,
				resumeToken: computeResumeToken(
					options.session,
					options.callId,
					options.stepIndex,
					observed,
					options.nonce,
				),
			};
		}
		return {
			kind: "failed",
			reason: "recipient_changed",
			message:
				"The payment or recipient changed after confirmation. Inspect the page before starting a new batch.",
		};
	}

	if (!observed) {
		return { kind: "allow" };
	}
	return {
		kind: "guard",
		fact: observed,
		resumeToken: computeResumeToken(
			options.session,
			options.callId,
			options.stepIndex,
			observed,
			options.nonce,
		),
	};
}
