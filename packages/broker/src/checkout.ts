import type { BpCheckoutSummary, PaymentEscalation } from "@hudson/protocol/bp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { BrowserEngineService } from "./browser.ts";
import type { CheckoutInspectorPort } from "./commerce.ts";
import { type BrokerFault, brokerFault } from "./errors.ts";
import { normalizeCurrencyCode, parseCheckoutGuardFact, parseLocaleAmount } from "./page-facts.ts";

const READ_CHECKOUT = `(() => {
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const first = (selector) => document.querySelector(selector);
  const valueOf = (node, attr) => node ? clean(node.getAttribute(attr) || node.textContent) : null;
  const cardInput = first('input[autocomplete^="cc-"], input[name*="card" i], input[id*="card" i]');
  const frames = Array.from(document.querySelectorAll("iframe")).map((f) => (f.getAttribute("src") || "") + " " + (f.getAttribute("title") || ""));
  let total = valueOf(first("[data-checkout-total]"), "data-checkout-total");
  if (!total) {
    for (const node of document.querySelectorAll('[itemprop="totalPrice"], [id*="total" i], [class*="total" i]')) {
      const text = clean(node.textContent);
      if (text && text.length <= 80 && !/subtotal/i.test(text + " " + node.id + " " + node.className)) { total = text; break; }
    }
  }
  const og = first('meta[property="og:site_name"]');
  const merchant = valueOf(first("[data-merchant], [data-seller]"), first("[data-merchant]") ? "data-merchant" : "data-seller") || (og && clean(og.content)) || clean(document.title) || location.hostname;
  const form = cardInput && cardInput.form;
  const control = (form && form.querySelector('button[type="submit"], input[type="submit"], button:not([type])')) ||
    Array.from(document.querySelectorAll('button, input[type="submit"]')).find((b) => /\\b(pay|place order|buy|purchase|complete order|confirm)\\b/i.test(clean(b.textContent || b.value)));
  const pathTo = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let index = 1;
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.tagName === node.tagName) index++;
      parts.unshift(node.tagName.toLowerCase() + ":nth-of-type(" + index + ")");
    }
    return "html > " + parts.join(" > ");
  };
  const saved = first("[data-saved-card]");
  const order = first("[data-order-id]");
  const declined = first("[data-payment-error], [data-payment-declined]");
  return {
    href: location.href,
    origin: location.origin,
    lang: document.documentElement.lang || navigator.language || "en-US",
    merchant,
    total,
    currency: valueOf(first("[data-currency]"), "data-currency"),
    subtotal: valueOf(first("[data-checkout-subtotal]"), "data-checkout-subtotal"),
    shipping: valueOf(first("[data-checkout-shipping]"), "data-checkout-shipping"),
    tax: valueOf(first("[data-checkout-tax]"), "data-checkout-tax"),
    items: Array.from(document.querySelectorAll("[data-line-item], .line-item")).slice(0, 50).map((node) => ({
      id: node.getAttribute("data-line-item") || null,
      title: clean(node.getAttribute("data-title") || node.textContent).slice(0, 200),
      quantity: Number(node.getAttribute("data-quantity") || 1),
      price: node.getAttribute("data-price"),
    })),
    cardForm: !!cardInput,
    processor: frames.find((f) => /stripe/i.test(f)) ? "stripe" : frames.find((f) => /braintree/i.test(f)) ? "braintree" : frames.find((f) => /adyen/i.test(f)) ? "adyen" : cardInput ? "native" : "none",
    paymentFrames: frames.filter((f) => /stripe|braintree|adyen/i.test(f)).length,
    captcha: frames.some((f) => /recaptcha|hcaptcha|turnstile/i.test(f)),
    threeDs: frames.some((f) => /3ds|three-d-secure|acs|challenge/i.test(f)),
    savedCard: saved ? { brand: saved.getAttribute("data-brand"), last4: saved.getAttribute("data-last4") } : null,
    orderId: order ? clean(order.getAttribute("data-order-id") || order.textContent) : null,
    confirmation: order ? clean((order.closest("[data-confirmation]") || order).innerText).slice(0, 300) : null,
    declined: declined ? clean(declined.textContent).slice(0, 300) || "The card was declined." : null,
    control: control ? pathTo(control) : null,
  };
})()`;

interface PageRead {
	readonly href: string;
	readonly origin: string;
	readonly lang: string;
	readonly merchant: string | null;
	readonly total: string | null;
	readonly currency: string | null;
	readonly subtotal: string | null;
	readonly shipping: string | null;
	readonly tax: string | null;
	readonly items: readonly {
		readonly id: string | null;
		readonly title: string;
		readonly quantity: number;
		readonly price: string | null;
	}[];
	readonly cardForm: boolean;
	readonly processor: "stripe" | "braintree" | "adyen" | "native" | "none";
	readonly paymentFrames: number;
	readonly captcha: boolean;
	readonly threeDs: boolean;
	readonly savedCard: { readonly brand: string | null; readonly last4: string | null } | null;
	readonly orderId: string | null;
	readonly confirmation: string | null;
	readonly declined: string | null;
	readonly control: string | null;
}

const MONEY =
	/(?:[$€£]\s*\d[\d.,\s]*\d|[$€£]\s*\d|[A-Z]{3}\s+\d[\d.,\s]*|\d[\d.,\s]*\s*(?:[A-Z]{3}\b|€))/u;
const CONFIRMATION_POLLS = 80;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const structuredOf = (output: unknown): Record<string, unknown> | undefined =>
	isRecord(output) && isRecord(output.structuredContent) ? output.structuredContent : undefined;

const amount = (
	text: string | null,
	currency: string | null,
	lang: string,
): { readonly minor: number; readonly currency: string } | undefined => {
	if (!text) return undefined;
	const token = MONEY.exec(text.normalize("NFKC"))?.[0]?.trim();
	const bare = /^\d[\d.,]*$/u.test(text.trim()) ? text.trim() : undefined;
	const raw = token ?? (bare && currency ? `${currency} ${bare}` : undefined);
	return raw === undefined ? undefined : parseLocaleAmount(raw, lang);
};

const isPageRead = (value: unknown): value is PageRead =>
	isRecord(value) && typeof value.origin === "string";

export function makeBrowserCheckoutInspector(browser: BrowserEngineService): CheckoutInspectorPort {
	const read = (tabId: string): Effect.Effect<PageRead, BrokerFault> =>
		browser.invokeSidecarRaw("eval", tabId, { expression: READ_CHECKOUT }).pipe(
			Effect.flatMap(({ output }) => {
				const value = structuredOf(output)?.value;
				return isPageRead(value)
					? Effect.succeed(value)
					: Effect.fail(
							brokerFault(
								"unavailable",
								{ reason: "checkout_unreadable", tab: tabId },
								{ message: "The checkout page could not be read.", preEffect: true },
							),
						);
			}),
		);

	const summarize = (page: PageRead): typeof BpCheckoutSummary.Type => {
		const currency = normalizeCurrencyCode(page.currency) ?? null;
		const total = amount(page.total, currency, page.lang);
		const code = currency ?? total?.currency;
		const part = (text: string | null) => amount(text, code ?? null, page.lang);
		const subtotal = part(page.subtotal);
		const shipping = part(page.shipping);
		const tax = part(page.tax);
		const escalation: PaymentEscalation | undefined = page.captcha
			? "captcha"
			: page.threeDs
				? "three_d_secure"
				: !page.cardForm && page.paymentFrames === 0 && !page.savedCard && !page.orderId
					? "unrecognized_form"
					: undefined;
		return {
			origin: page.origin,
			url: page.href,
			...(page.merchant ? { merchant: page.merchant } : {}),
			items: page.items
				.filter((item) => item.title.length > 0)
				.map((item) => {
					const unit = part(item.price);
					return {
						...(item.id ? { id: item.id } : {}),
						title: item.title,
						quantity: Number.isSafeInteger(item.quantity) && item.quantity >= 0 ? item.quantity : 1,
						...(unit ? { unitMinor: unit.minor } : {}),
					};
				}),
			...(subtotal ? { subtotalMinor: subtotal.minor } : {}),
			...(shipping ? { shippingMinor: shipping.minor } : {}),
			...(tax ? { taxMinor: tax.minor } : {}),
			...(total ? { totalMinor: total.minor } : {}),
			...(code ? { currency: code } : {}),
			zeroCostCommitment:
				total?.minor === 0 && !page.cardForm && page.paymentFrames === 0 && !page.savedCard,
			extractedBy: "code",
			paymentForm: {
				present: page.cardForm || page.paymentFrames > 0,
				processor: page.processor,
				frames: page.paymentFrames,
			},
			...(page.savedCard
				? {
						savedCard: {
							...(page.savedCard.brand ? { brand: page.savedCard.brand } : {}),
							...(page.savedCard.last4 ? { last4: page.savedCard.last4 } : {}),
						},
					}
				: {}),
			...(escalation ? { escalation } : {}),
			...(page.orderId
				? {
						confirmation: {
							orderId: page.orderId,
							...(page.confirmation ? { text: page.confirmation } : {}),
						},
					}
				: {}),
		};
	};

	const outcomeOf = (page: PageRead) =>
		page.orderId
			? ({
					status: "completed",
					orderId: page.orderId,
					confirmation: page.confirmation ?? page.orderId,
				} as const)
			: page.declined
				? ({ status: "declined", message: page.declined } as const)
				: undefined;

	const settled = (tabId: string) =>
		Effect.gen(function* () {
			for (let polls = 0; polls < CONFIRMATION_POLLS; polls++) {
				const outcome = yield* read(tabId).pipe(
					Effect.map(outcomeOf),
					Effect.orElseSucceed(() => undefined),
				);
				if (outcome) return outcome;
				yield* Effect.sleep(Duration.millis(250));
			}
			return undefined;
		});

	return {
		inspectCheckout: (tabId) =>
			Effect.gen(function* () {
				const page = yield* read(tabId);
				const shot = yield* browser.invokeSidecarRaw("screenshot", tabId, {
					format: "jpeg",
					quality: 70,
				});
				const image =
					isRecord(shot.output) && Array.isArray(shot.output.content)
						? shot.output.content.find(
								(part): part is { readonly data: string } =>
									isRecord(part) && part.type === "image" && typeof part.data === "string",
							)
						: undefined;
				const bytes =
					shot.body ?? (image ? Uint8Array.from(Buffer.from(image.data, "base64")) : undefined);
				if (!bytes)
					return yield* brokerFault(
						"unavailable",
						{ reason: "checkout_screenshot_missing", tab: tabId },
						{ message: "The checkout page could not be captured.", preEffect: true },
					);
				return { summary: summarize(page), screenshotBytes: Uint8Array.from(bytes) };
			}),
		submitOrder: ({ tabId, expected }) =>
			Effect.gen(function* () {
				const page = yield* read(tabId).pipe(Effect.option);
				if (page._tag === "None" || !page.value.control)
					return {
						kind: "not_placed",
						message: "No order button was found on the checkout page.",
					} as const;
				const selector = page.value.control;
				const first = yield* browser
					.invokeSidecarRaw("click", tabId, { selector })
					.pipe(Effect.result);
				if (first._tag === "Failure")
					return first.failure.preEffect === true || first.failure.code !== "unavailable"
						? ({ kind: "not_placed", message: first.failure.message } as const)
						: ({ kind: "lost_after_click", message: first.failure.message } as const);
				const firstOut = first.success.output;
				if (isRecord(firstOut) && firstOut.isError === true)
					return { kind: "not_placed", message: "The order button could not be pressed." } as const;
				const guard =
					structuredOf(firstOut) ??
					(isRecord(firstOut) && firstOut.state === "guard" ? firstOut : undefined);
				if (guard?.state === "guard") {
					const parsed = parseCheckoutGuardFact(guard.fact);
					const resumeToken = typeof guard.resumeToken === "string" ? guard.resumeToken.trim() : "";
					const expectedCurrency = normalizeCurrencyCode(expected.currency);
					const invalidTotal =
						expected.totalMinor !== undefined &&
						(parsed.totalMinor === undefined ||
							!Number.isSafeInteger(parsed.totalMinor) ||
							parsed.totalMinor < 0 ||
							parsed.totalMinor !== expected.totalMinor);
					const invalidCurrency =
						expected.currency !== undefined &&
						(expectedCurrency === undefined ||
							parsed.currency === undefined ||
							parsed.currency !== expectedCurrency);
					const unexpectedMalformedTotal =
						expected.totalMinor === undefined &&
						isRecord(guard.fact) &&
						guard.fact.total !== undefined &&
						(parsed.totalMinor === undefined ||
							!Number.isSafeInteger(parsed.totalMinor) ||
							parsed.totalMinor < 0);
					if (
						!isRecord(guard.fact) ||
						!parsed.validCheckoutKind ||
						parsed.currencyConflict ||
						resumeToken.length === 0 ||
						invalidTotal ||
						invalidCurrency ||
						unexpectedMalformedTotal
					) {
						const shownTotal =
							parsed.totalMinor !== undefined ? String(parsed.totalMinor) : "unknown";
						const shownCurrency = parsed.currency ?? "unknown";
						return {
							kind: "not_placed",
							message: `The checkout showed ${shownTotal} ${shownCurrency} when the order button was pressed, which could not be verified against the approved amount.`,
						} as const;
					}
					const resumed = yield* browser
						.invokeSidecarRaw("click", tabId, {
							selector,
							resumeToken,
						})
						.pipe(Effect.result);
					if (resumed._tag === "Failure")
						return resumed.failure.preEffect === true || resumed.failure.code !== "unavailable"
							? ({ kind: "not_placed", message: resumed.failure.message } as const)
							: ({ kind: "lost_after_click", message: resumed.failure.message } as const);
					const resumedOut = resumed.success.output;
					const resumedGuard =
						structuredOf(resumedOut) ??
						(isRecord(resumedOut) && resumedOut.state === "guard" ? resumedOut : undefined);
					if (
						(isRecord(resumedOut) && resumedOut.isError === true) ||
						resumedGuard?.state === "guard"
					)
						return {
							kind: "not_placed",
							message:
								"The checkout changed while the order was being placed; nothing was ordered.",
						} as const;
				}
				const outcome = yield* settled(tabId);
				if (outcome?.status === "completed")
					return {
						kind: "completed",
						orderId: outcome.orderId,
						confirmation: outcome.confirmation,
					} as const;
				if (outcome?.status === "declined")
					return { kind: "declined", message: outcome.message } as const;
				return {
					kind: "lost_after_click",
					message: "The order button was pressed but no confirmation appeared.",
				} as const;
			}),
		readBackOrder: ({ tabId }) =>
			read(tabId).pipe(
				Effect.map(
					(page) =>
						outcomeOf(page) ?? {
							status: "unknown" as const,
							message: "The checkout shows neither a confirmation nor a decline yet.",
						},
				),
				Effect.orElseSucceed(() => ({
					status: "unknown" as const,
					message: "The checkout tab could not be read back.",
				})),
			),
	};
}
