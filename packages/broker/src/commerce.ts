import {
	type BpBrowserCallOutcome,
	type BpBrowserPayParams,
	type BpCheckoutSummary,
	type BpPaymentLinkTokenParams,
	type BpPaymentLinkTokenResult,
	type BpPaymentRailPlan,
	type BpPaymentSubmission,
	ownerRailOrder,
	type PaymentEscalation,
	type PaymentRail,
	type PurchaseReceipt,
} from "@hudson/protocol/bp";
import { derivedKey, hexEncode, sha256, zeroize } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { BrowserEngineService } from "./browser.ts";
import { makeBrowserCheckoutInspector } from "./checkout.ts";
import { type BrokerFault, brokerPreEffectFault } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";
import { normalizeCurrencyCode } from "./page-facts.ts";
import { encodeSecretBytes, type SecretProviderService } from "./secrets.ts";

const LINK_SUPPORTED_CURRENCIES = new Set(["USD", "CAD"]);
const LINK_MAX_PER_PURCHASE_MINOR = 50_000;

interface StripeLinkWalletPort {
	readonly status: () => Effect.Effect<{
		readonly state: "ready" | "not_installed" | "signed_out" | "region_unsupported" | "unavailable";
		readonly detail?: string;
	}>;
	readonly issueVirtualCard: (request: {
		readonly spendKey: string;
		readonly amountMinor: number;
		readonly currency: string;
		readonly merchantName: string;
		readonly merchantOrigin: string;
	}) => Effect.Effect<
		{
			readonly spendRequestId: string;
			readonly number: Uint8Array<ArrayBuffer>;
			readonly expMonth: Uint8Array<ArrayBuffer>;
			readonly expYear: Uint8Array<ArrayBuffer>;
			readonly cvc: Uint8Array<ArrayBuffer>;
			readonly brand: string;
			readonly last4: string;
		},
		{
			readonly status: "unavailable" | "limit_exceeded" | "region_unsupported" | "declined";
			readonly message: string;
		}
	>;
	readonly issueUcpToken: (request: {
		readonly idempotencyKey: string;
		readonly envelopeId: string;
		readonly amountMinor: number;
		readonly currency: string;
		readonly merchantName: string;
		readonly merchantUrl: string;
	}) => Effect.Effect<
		{
			readonly spendRequestId: string;
			readonly tokenBytes: Uint8Array<ArrayBuffer>;
		},
		{
			readonly status: "unavailable" | "limit_exceeded" | "region_unsupported" | "declined";
			readonly message: string;
		}
	>;
}

interface PolicySpendSettlementPort {
	readonly recordSettlement: (receipt: PurchaseReceipt) => Effect.Effect<void>;
}

export interface CheckoutInspectorPort {
	readonly inspectCheckout: (tabId: string) => Effect.Effect<
		{
			readonly summary: typeof BpCheckoutSummary.Type;
			readonly screenshotBytes: Uint8Array<ArrayBuffer>;
		},
		BrokerFault
	>;
	readonly submitOrder: (input: {
		readonly tabId: string;
		readonly rail: PaymentRail;
		readonly idempotencyKey: string;
		readonly expected: { readonly totalMinor?: number; readonly currency?: string };
	}) => Effect.Effect<
		| { readonly kind: "completed"; readonly orderId: string; readonly confirmation: string }
		| { readonly kind: "escalation"; readonly reason: PaymentEscalation; readonly message: string }
		| { readonly kind: "declined"; readonly message: string }
		| { readonly kind: "not_placed"; readonly message: string }
		| { readonly kind: "lost_after_click"; readonly message: string }
	>;
	readonly readBackOrder: (input: {
		readonly tabId: string;
		readonly envelopeId: string;
	}) => Effect.Effect<
		| { readonly status: "completed"; readonly orderId: string; readonly confirmation: string }
		| { readonly status: "not_placed"; readonly message: string }
		| { readonly status: "declined"; readonly message: string }
		| { readonly status: "unknown"; readonly message: string }
	>;
}

export interface CommerceEngineService {
	readonly pay: (
		params: typeof BpBrowserPayParams.Type,
	) => Effect.Effect<
		{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly linkToken: (params: typeof BpPaymentLinkTokenParams.Type) => Effect.Effect<
		{
			readonly result: typeof BpPaymentLinkTokenResult.Type;
			readonly body?: Uint8Array<ArrayBuffer>;
		},
		BrokerFault
	>;
	readonly getSubmissionReceipt: (
		threadId: string,
		envelopeId: string,
	) => Effect.Effect<PurchaseReceipt | undefined>;
}

export class CommerceEngine extends Context.Service<CommerceEngine, CommerceEngineService>()(
	"@hudson/broker/CommerceEngine",
) {}

export interface CommerceEngineOptions {
	readonly stripeLink?: StripeLinkWalletPort;
	readonly inspector?: CheckoutInspectorPort;
	readonly policySettlement?: PolicySpendSettlementPort;
	readonly ownerRailOrderOverride?: readonly string[];
	readonly ownerChromeConnected?: () => Effect.Effect<boolean>;
}

export function deriveUcpIdempotencyKey(threadId: string, envelopeId: string): string {
	return derivedKey("hudson/broker/ucp-checkout", threadId, envelopeId);
}

export function makeInMemoryCheckoutInspector(
	initial: typeof BpCheckoutSummary.Type,
	hooks?: {
		readonly onSubmit?: (rail: PaymentRail) =>
			| { readonly kind: "completed"; readonly orderId: string; readonly confirmation: string }
			| {
					readonly kind: "escalation";
					readonly reason: PaymentEscalation;
					readonly message: string;
			  }
			| { readonly kind: "declined"; readonly message: string }
			| { readonly kind: "not_placed"; readonly message: string }
			| { readonly kind: "lost_after_click"; readonly message: string };
		readonly onReadBack?: () =>
			| { readonly status: "completed"; readonly orderId: string; readonly confirmation: string }
			| { readonly status: "not_placed"; readonly message: string }
			| { readonly status: "declined"; readonly message: string }
			| { readonly status: "unknown"; readonly message: string };
		readonly getCurrentSummary?: () => typeof BpCheckoutSummary.Type;
	},
): CheckoutInspectorPort {
	const jpeg = new Uint8Array([
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
	]);
	return {
		inspectCheckout: () =>
			Effect.sync(() => {
				const copy = new Uint8Array(new ArrayBuffer(jpeg.byteLength));
				copy.set(jpeg);
				return {
					summary: hooks?.getCurrentSummary ? hooks.getCurrentSummary() : initial,
					screenshotBytes: copy,
				};
			}),
		submitOrder: ({ rail }) =>
			Effect.sync(() =>
				hooks?.onSubmit
					? hooks.onSubmit(rail)
					: { kind: "completed", orderId: "ORD-1001", confirmation: "Order confirmed" },
			),
		readBackOrder: () =>
			Effect.sync(() =>
				hooks?.onReadBack
					? hooks.onReadBack()
					: {
							status: "completed",
							orderId: "ORD-1001",
							confirmation: "Order confirmed on readback",
						},
			),
	};
}

export function makeCommerceEngine(
	ledger: BrokerLedgerService,
	browser: BrowserEngineService,
	secrets: SecretProviderService,
	options?: CommerceEngineOptions,
): Effect.Effect<CommerceEngineService> {
	return Effect.gen(function* () {
		const inspector = options?.inspector ?? makeBrowserCheckoutInspector(browser);
		const submissions = new Map<
			string,
			Deferred.Deferred<
				{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
				BrokerFault
			>
		>();

		const buildRailPlan = (
			threadId: string,
			checkout: typeof BpCheckoutSummary.Type,
			requestedRails?: readonly PaymentRail[],
		): Effect.Effect<{
			readonly rails: readonly (typeof BpPaymentRailPlan.Type)[];
			readonly selected: PaymentRail;
			readonly instrument: string;
		}> =>
			Effect.gen(function* () {
				const { railOrder } = ownerRailOrder(options?.ownerRailOrderOverride);
				const ordered: readonly PaymentRail[] =
					requestedRails && requestedRails.length > 0 ? requestedRails : railOrder;
				const linkState = options?.stripeLink
					? (yield* options.stripeLink.status()).state
					: ("not_installed" as const);
				const chromeConnected = options?.ownerChromeConnected
					? yield* options.ownerChromeConnected()
					: (yield* browser.extensionStatus()).connected;
				const cards = yield* secrets
					.listMetadata({ category: "credit_card", threadId })
					.pipe(Effect.orElseSucceed(() => []));
				const onePasswordCard = cards.find((c) => c.provider !== "hudson_vault");
				const vaultCard = cards.find((c) => c.provider === "hudson_vault");

				const plan: (typeof BpPaymentRailPlan.Type)[] = [];
				for (const rail of ordered) {
					if (rail === "web_stripe_link_vcard") {
						const normalizedCurrency = normalizeCurrencyCode(checkout.currency);
						const currencyOk =
							checkout.currency === undefined ||
							(normalizedCurrency !== undefined &&
								LINK_SUPPORTED_CURRENCIES.has(normalizedCurrency));
						const limitOk =
							checkout.totalMinor === undefined ||
							checkout.totalMinor <= LINK_MAX_PER_PURCHASE_MINOR;
						const available = linkState === "ready" && currencyOk && limitOk;
						plan.push({
							rail,
							label: "Stripe Link virtual card",
							available,
							...(!available
								? {
										reason:
											linkState !== "ready"
												? `link_${linkState}`
												: !currencyOk
													? "unsupported_currency"
													: "limit_exceeded",
									}
								: {}),
						});
					} else if (rail === "owner_chrome_saved") {
						const available = chromeConnected && Boolean(checkout.savedCard);
						plan.push({
							rail,
							label: checkout.savedCard?.last4
								? `Saved card ····${checkout.savedCard.last4}`
								: "Owner Chrome saved card",
							available,
							...(checkout.savedCard?.brand ? { brand: checkout.savedCard.brand } : {}),
							...(checkout.savedCard?.last4 ? { last4: checkout.savedCard.last4 } : {}),
							...(!available
								? { reason: chromeConnected ? "no_saved_card" : "not_connected" }
								: {}),
						});
					} else if (rail === "1password_card") {
						const available = onePasswordCard !== undefined;
						plan.push({
							rail,
							label: onePasswordCard ? `1Password ${onePasswordCard.title}` : "1Password card",
							available,
							...(onePasswordCard ? { handle: onePasswordCard.handle } : {}),
							...(onePasswordCard?.cardHint?.brand
								? { brand: onePasswordCard.cardHint.brand }
								: {}),
							...(onePasswordCard?.cardHint?.last4
								? { last4: onePasswordCard.cardHint.last4 }
								: {}),
							...(!available ? { reason: "no_cards" } : {}),
						});
					} else if (rail === "vault_card") {
						const available = vaultCard !== undefined;
						plan.push({
							rail,
							label: vaultCard ? `Vault ${vaultCard.title}` : "Hudson vault card",
							available,
							...(vaultCard ? { handle: vaultCard.handle } : {}),
							...(vaultCard?.cardHint?.brand ? { brand: vaultCard.cardHint.brand } : {}),
							...(vaultCard?.cardHint?.last4 ? { last4: vaultCard.cardHint.last4 } : {}),
							...(!available ? { reason: "no_cards" } : {}),
						});
					} else if (rail === "ucp_stripe_link") {
						plan.push({
							rail,
							label: "UCP Stripe Link token",
							available: linkState === "ready",
							...(linkState !== "ready" ? { reason: `link_${linkState}` } : {}),
						});
					}
				}
				const handoffEntry: typeof BpPaymentRailPlan.Type = {
					rail: "handoff",
					label: "Owner handoff",
					available: true,
				};
				plan.push(handoffEntry);
				const picked = plan.find((p) => p.available) ?? handoffEntry;
				return {
					rails: plan,
					selected: picked.rail,
					instrument: picked.label,
				};
			});

		const persistReceiptAndSettle = (
			threadId: string,
			envelopeId: string,
			submission: typeof BpPaymentSubmission.Type,
			meta: {
				readonly rail?: PaymentRail;
				readonly instrument?: string;
				readonly brand?: string;
				readonly last4?: string;
				readonly spendRequestId?: string;
				readonly attempts: readonly { readonly rail: PaymentRail; readonly reason: string }[];
			},
		): Effect.Effect<PurchaseReceipt, BrokerFault> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const receipt: PurchaseReceipt = {
					envelopeId,
					threadId,
					status: submission.status,
					...(meta.rail !== undefined ? { rail: meta.rail } : {}),
					...(meta.instrument !== undefined ? { instrument: meta.instrument } : {}),
					...(meta.brand !== undefined ? { brand: meta.brand } : {}),
					...(meta.last4 !== undefined ? { last4: meta.last4 } : {}),
					...(submission.status === "completed" && submission.orderId !== undefined
						? { orderId: submission.orderId }
						: {}),
					...(submission.status === "completed" && submission.confirmation !== undefined
						? { confirmation: submission.confirmation }
						: {}),
					...(meta.spendRequestId !== undefined ? { spendRequestId: meta.spendRequestId } : {}),
					...(meta.attempts.length > 0 ? { attemptedRails: [...meta.attempts] } : {}),
					settledAt: now,
				};
				yield* ledger.withTx((db) => {
					db.query(
						`UPDATE broker_payment_submission
						SET state = ?, rail = ?, spend_request_id = ?, receipt_json = ?, updated_at = ?
						WHERE thread_id = ? AND envelope_id = ?`,
					).run(
						receipt.status,
						meta.rail ?? null,
						meta.spendRequestId ?? null,
						JSON.stringify(receipt),
						now,
						threadId,
						envelopeId,
					);
				});
				if (options?.policySettlement) {
					yield* options.policySettlement.recordSettlement(receipt);
				}
				return receipt;
			});

		const wrapCompleted = (
			structured: unknown,
			text: string,
			body?: Uint8Array<ArrayBuffer>,
		): { readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> } => ({
			result: {
				state: "completed" as const,
				content: [{ type: "text", text }],
				structured: structured as never,
				isError: false,
				untrusted: true,
			},
			...(body !== undefined ? { body } : {}),
		});

		const checkQuoteDrift = (
			params: typeof BpBrowserPayParams.Type,
			checkout: typeof BpCheckoutSummary.Type,
		): {
			readonly drifted: boolean;
			readonly previous?: {
				readonly merchant?: string;
				readonly totalMinor: number;
				readonly currency: string;
			};
		} => {
			const expectedCurrency = normalizeCurrencyCode(params.expectedCurrency);
			const actualCurrency = normalizeCurrencyCode(checkout.currency);
			const safePreviousTotal =
				params.expectedTotalMinor !== undefined &&
				Number.isSafeInteger(params.expectedTotalMinor) &&
				params.expectedTotalMinor >= 0
					? params.expectedTotalMinor
					: checkout.totalMinor !== undefined &&
							Number.isSafeInteger(checkout.totalMinor) &&
							checkout.totalMinor >= 0
						? checkout.totalMinor
						: 0;
			const safePreviousCurrency = expectedCurrency ?? actualCurrency ?? "USD";
			if (
				params.expectedTotalMinor !== undefined &&
				(!Number.isSafeInteger(params.expectedTotalMinor) ||
					params.expectedTotalMinor < 0 ||
					checkout.totalMinor === undefined ||
					!Number.isSafeInteger(checkout.totalMinor) ||
					checkout.totalMinor < 0 ||
					params.expectedTotalMinor !== checkout.totalMinor)
			) {
				return {
					drifted: true,
					previous: {
						...(params.expectedMerchant !== undefined ? { merchant: params.expectedMerchant } : {}),
						totalMinor: safePreviousTotal,
						currency: safePreviousCurrency,
					},
				};
			}
			if (
				params.expectedCurrency !== undefined &&
				(expectedCurrency === undefined ||
					actualCurrency === undefined ||
					expectedCurrency !== actualCurrency)
			) {
				return {
					drifted: true,
					previous: {
						...(params.expectedMerchant !== undefined ? { merchant: params.expectedMerchant } : {}),
						totalMinor: safePreviousTotal,
						currency: safePreviousCurrency,
					},
				};
			}
			if (params.expectedMerchant !== undefined) {
				const expectedMerchant = params.expectedMerchant.trim().toLowerCase();
				const actualMerchant = checkout.merchant?.trim().toLowerCase();
				if (!expectedMerchant || !actualMerchant || expectedMerchant !== actualMerchant) {
					return {
						drifted: true,
						previous: {
							merchant: params.expectedMerchant,
							totalMinor: safePreviousTotal,
							currency: safePreviousCurrency,
						},
					};
				}
			}
			return { drifted: false };
		};

		const pay: CommerceEngineService["pay"] = (params) =>
			Effect.gen(function* () {
				const phase = params.phase ?? "submit";
				if (
					!options?.inspector &&
					!(yield* browser.status({ threadId: params.threadId })).result.connected
				)
					return yield* brokerPreEffectFault(
						"unavailable",
						{ reason: "browser_unavailable" },
						"No browser is available to read the checkout.",
					);
				const ownedTab = yield* browser.requireOwnedTab(
					params.threadId,
					params.tab ?? params.session,
				);
				const tabId = ownedTab.tabId;

				if (phase === "quote") {
					const { summary, screenshotBytes } = yield* inspector.inspectCheckout(tabId);
					const plan = yield* buildRailPlan(params.threadId, summary, params.rails);
					const screenshotSha256 = hexEncode(sha256(screenshotBytes));
					const quote = {
						status: "quote" as const,
						checkout: summary,
						rails: plan.rails,
						selected: plan.selected,
						instrument: plan.instrument,
						screenshotSha256,
						screenshotMediaType: "image/jpeg" as const,
					};
					return wrapCompleted(
						quote,
						`Quoted ${summary.merchant ?? summary.origin}: ${summary.totalMinor ?? 0} ${summary.currency ?? "USD"} via ${plan.selected}`,
						screenshotBytes,
					);
				}

				if (!params.envelopeId) {
					return yield* Effect.fail(brokerPreEffectFault("invalid", { path: "envelopeId" }));
				}
				const envelopeId = params.envelopeId;
				const submissionKey = `${params.threadId}\0${envelopeId}`;

				if (phase === "reconcile") {
					const inFlight = submissions.get(submissionKey);
					if (inFlight) return yield* Deferred.await(inFlight);
					const existing = ledger.db
						.query<
							{ state: string; rail: string | null; receipt_json: string | null },
							[string, string]
						>(
							"SELECT state, rail, receipt_json FROM broker_payment_submission WHERE thread_id = ? AND envelope_id = ?",
						)
						.get(params.threadId, envelopeId);
					if (!existing) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"not_found",
								{ envelopeId, reason: "unsubmitted_envelope" },
								"Cannot reconcile a payment envelope that has never been submitted",
							),
						);
					}
					if (existing.receipt_json) {
						const saved = JSON.parse(existing.receipt_json) as PurchaseReceipt;
						if (saved.status !== "unknown") {
							return wrapCompleted(saved, `Reconciled payment ${envelopeId}: ${saved.status}`);
						}
					}
					const recordedRail = (existing.rail ?? "handoff") as PaymentRail;
					const readBack = yield* inspector.readBackOrder({ tabId, envelopeId });
					const submission: typeof BpPaymentSubmission.Type =
						readBack.status === "completed"
							? {
									status: "completed",
									rail: recordedRail,
									instrument: params.instrument ?? recordedRail,
									orderId: readBack.orderId,
									confirmation: readBack.confirmation,
									filled: [],
								}
							: readBack.status === "declined"
								? { status: "declined", rail: recordedRail, message: readBack.message }
								: { status: "not_placed", message: readBack.message };
					if (readBack.status === "unknown") {
						return {
							result: {
								state: "unknown",
								message: readBack.message,
							},
						};
					}
					const receipt = yield* persistReceiptAndSettle(params.threadId, envelopeId, submission, {
						rail: recordedRail,
						attempts: [],
					});
					return wrapCompleted(receipt, `Reconciled payment ${envelopeId}: ${receipt.status}`);
				}

				const beforeFill = yield* inspector.inspectCheckout(tabId);
				if (beforeFill.summary.escalation) {
					const handedOff: typeof BpPaymentSubmission.Type = {
						status: "handed_off",
						reason: beforeFill.summary.escalation,
						message: `Checkout requires owner handoff (${beforeFill.summary.escalation})`,
						tab: tabId,
						liveView: `browser/${tabId}`,
					};
					return wrapCompleted(handedOff, handedOff.message);
				}

				const driftBeforeFill = checkQuoteDrift(params, beforeFill.summary);
				if (driftBeforeFill.drifted && driftBeforeFill.previous) {
					const changed: typeof BpPaymentSubmission.Type = {
						status: "quote_changed",
						previous: driftBeforeFill.previous,
						current: beforeFill.summary,
					};
					return wrapCompleted(changed, "Checkout quote changed before fill");
				}

				// invariant(03-host-broker §184): reserve unique payment_submission(thread_id, envelope_id) BEFORE issuing virtual card or filling card fields
				const reserveTs = yield* Clock.currentTimeMillis;
				const idempotencyKey = deriveUcpIdempotencyKey(params.threadId, envelopeId);
				const reservation = yield* ledger.withTx((db) => {
					const existing = db
						.query<
							{ state: string; call_id: string; receipt_json: string | null },
							[string, string]
						>(
							`SELECT state, call_id, receipt_json FROM broker_payment_submission
							WHERE thread_id = ? AND envelope_id = ?`,
						)
						.get(params.threadId, envelopeId);
					if (existing) {
						return {
							admitted: false as const,
							state: existing.state,
							originalCallId: existing.call_id,
							receiptJson: existing.receipt_json,
						};
					}
					db.query(
						`INSERT INTO broker_payment_submission (
							thread_id, envelope_id, state, call_id, expected_digest,
							expected_total_minor, expected_currency, expected_merchant,
							rail, spend_request_id, idempotency_key, created_at, updated_at
						) VALUES (?, ?, 'preparing', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
					).run(
						params.threadId,
						envelopeId,
						params.callId,
						params.expectedDigest ?? "",
						params.expectedTotalMinor ?? beforeFill.summary.totalMinor ?? 0,
						normalizeCurrencyCode(params.expectedCurrency) ??
							normalizeCurrencyCode(beforeFill.summary.currency) ??
							"USD",
						params.expectedMerchant ?? beforeFill.summary.merchant ?? null,
						idempotencyKey,
						reserveTs,
						reserveTs,
					);
					return { admitted: true as const };
				});

				if (!reservation.admitted) {
					if (reservation.receiptJson) {
						const existingReceipt = JSON.parse(reservation.receiptJson) as PurchaseReceipt;
						return wrapCompleted(
							existingReceipt,
							`Duplicate payment submission prevented for ${envelopeId} (state=${existingReceipt.status})`,
						);
					}
					return {
						result: {
							state: "unknown",
							message: `Payment envelope ${envelopeId} is already in state '${reservation.state}' under call '${reservation.originalCallId}'; reconcile instead of submitting again.`,
						},
					};
				}

				const placed = yield* Deferred.make<
					{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
					BrokerFault
				>();
				submissions.set(submissionKey, placed);
				return yield* Effect.gen(function* () {
					const releasePreparingReservation = () =>
						ledger
							.withTx((db) => {
								db.query(
									`DELETE FROM broker_payment_submission
								WHERE thread_id = ? AND envelope_id = ? AND state = 'preparing' AND call_id = ?`,
								).run(params.threadId, envelopeId, params.callId);
							})
							.pipe(Effect.ignore);

					const prepareAndFill = Effect.gen(function* () {
						const plan = yield* buildRailPlan(params.threadId, beforeFill.summary, params.rails);
						const attempts: { rail: PaymentRail; reason: string }[] = [];
						let chosenRail: PaymentRail = plan.selected;
						let chosenInstrument = plan.instrument;
						let brand: string | undefined;
						let last4: string | undefined;
						let spendRequestId: string | undefined;
						const filledRoles: string[] = [];

						for (const candidate of plan.rails) {
							if (!candidate.available) {
								attempts.push({ rail: candidate.rail, reason: candidate.reason ?? "unavailable" });
								continue;
							}
							if (candidate.rail === "handoff") {
								yield* releasePreparingReservation();
								const handedOff: typeof BpPaymentSubmission.Type = {
									status: "handed_off",
									reason: "no_instrument",
									message: "No eligible automated payment rail available; handing off to owner.",
									tab: tabId,
									liveView: `browser/${tabId}`,
									attempts,
								};
								return { early: wrapCompleted(handedOff, handedOff.message) };
							}
							if (candidate.rail === "web_stripe_link_vcard" && options?.stripeLink) {
								const vcard = yield* Effect.result(
									options.stripeLink.issueVirtualCard({
										spendKey: envelopeId,
										amountMinor: beforeFill.summary.totalMinor ?? params.expectedTotalMinor ?? 0,
										currency:
											normalizeCurrencyCode(beforeFill.summary.currency) ??
											normalizeCurrencyCode(params.expectedCurrency) ??
											"USD",
										merchantName: beforeFill.summary.merchant ?? beforeFill.summary.origin,
										merchantOrigin: beforeFill.summary.origin,
									}),
								);
								if (vcard._tag === "Failure") {
									attempts.push({ rail: candidate.rail, reason: vcard.failure.status });
									continue;
								}
								const cardData = vcard.success;
								yield* browser
									.privateFillTab({
										tabId,
										frameOrigin: beforeFill.summary.origin,
										expectedOrigin: beforeFill.summary.origin,
										kind: "card",
										fields: [
											{ role: "card_number", bytes: cardData.number },
											{ role: "card_exp_month", bytes: cardData.expMonth },
											{ role: "card_exp_year", bytes: cardData.expYear },
											{ role: "card_cvc", bytes: cardData.cvc },
										],
									})
									.pipe(
										Effect.tap((res) =>
											Effect.sync(() => {
												for (const r of res.roles) filledRoles.push(r);
											}),
										),
										Effect.ensuring(
											Effect.sync(() => {
												zeroize(cardData.number);
												zeroize(cardData.expMonth);
												zeroize(cardData.expYear);
												zeroize(cardData.cvc);
											}),
										),
									);
								chosenRail = candidate.rail;
								chosenInstrument = `Stripe Link ${cardData.brand} ····${cardData.last4}`;
								brand = cardData.brand;
								last4 = cardData.last4;
								spendRequestId = cardData.spendRequestId;
								break;
							}
							if (
								(candidate.rail === "1password_card" || candidate.rail === "vault_card") &&
								candidate.handle
							) {
								yield* secrets
									.withResolvedCard(
										{
											handle: candidate.handle,
											threadId: params.threadId,
											expectedOrigin: beforeFill.summary.origin,
										},
										(card) =>
											browser
												.privateFillTab({
													tabId,
													frameOrigin: beforeFill.summary.origin,
													expectedOrigin: beforeFill.summary.origin,
													kind: "card",
													fields: [
														{ role: "card_number", bytes: Redacted.value(card.number) },
														{ role: "card_exp_month", bytes: Redacted.value(card.expMonth) },
														{ role: "card_exp_year", bytes: Redacted.value(card.expYear) },
														{ role: "card_cvc", bytes: Redacted.value(card.cvc) },
													],
												})
												.pipe(
													Effect.tap((res) =>
														Effect.sync(() => {
															for (const r of res.roles) filledRoles.push(r);
															brand = card.brand ?? candidate.brand;
															last4 = card.last4 ?? candidate.last4;
														}),
													),
												),
									)
									.pipe(
										Effect.mapError((err) =>
											brokerPreEffectFault("unavailable", { reason: err.code }, err.message),
										),
									);
								chosenRail = candidate.rail;
								chosenInstrument = candidate.label;
								break;
							}
							if (candidate.rail === "owner_chrome_saved") {
								chosenRail = candidate.rail;
								chosenInstrument = candidate.label;
								brand = candidate.brand;
								last4 = candidate.last4;
								break;
							}
						}

						const beforeSubmit = yield* inspector.inspectCheckout(tabId);
						const driftBeforeSubmit = checkQuoteDrift(params, beforeSubmit.summary);
						if (driftBeforeSubmit.drifted && driftBeforeSubmit.previous) {
							yield* releasePreparingReservation();
							const changed: typeof BpPaymentSubmission.Type = {
								status: "quote_changed",
								previous: driftBeforeSubmit.previous,
								current: beforeSubmit.summary,
							};
							return { early: wrapCompleted(changed, "Checkout quote changed before submit") };
						}

						// invariant(03-host-broker §184): persist payment_submission = 'submitting' BEFORE clicking submit
						const now = yield* Clock.currentTimeMillis;
						yield* ledger.withTx((db) => {
							db.query(
								`UPDATE broker_payment_submission
							SET state = 'submitting', rail = ?, spend_request_id = ?, updated_at = ?
							WHERE thread_id = ? AND envelope_id = ? AND call_id = ?`,
							).run(
								chosenRail,
								spendRequestId ?? null,
								now,
								params.threadId,
								envelopeId,
								params.callId,
							);
						});

						return {
							early: undefined,
							now,
							chosenRail,
							chosenInstrument,
							brand,
							last4,
							spendRequestId,
							filledRoles,
							attempts,
						};
					}).pipe(Effect.onError(() => releasePreparingReservation()));

					const prepared = yield* prepareAndFill;
					if (prepared.early !== undefined) {
						return prepared.early;
					}
					const {
						now,
						chosenRail,
						chosenInstrument,
						brand,
						last4,
						spendRequestId,
						filledRoles,
						attempts,
					} = prepared;

					const submitted = yield* inspector.submitOrder({
						tabId,
						rail: chosenRail,
						idempotencyKey,
						expected: {
							...(params.expectedTotalMinor !== undefined
								? { totalMinor: params.expectedTotalMinor }
								: {}),
							...(params.expectedCurrency !== undefined
								? { currency: params.expectedCurrency }
								: {}),
						},
					});

					if (submitted.kind === "lost_after_click") {
						const readBack = yield* inspector.readBackOrder({ tabId, envelopeId });
						if (readBack.status === "unknown") {
							yield* ledger.withTx((db) => {
								db.query(
									"UPDATE broker_payment_submission SET state = 'unknown', updated_at = ? WHERE thread_id = ? AND envelope_id = ?",
								).run(now, params.threadId, envelopeId);
							});
							return {
								result: {
									state: "unknown" as const,
									message: readBack.message,
								},
							};
						}
						if (readBack.status === "completed") {
							const sub: typeof BpPaymentSubmission.Type = {
								status: "completed",
								rail: chosenRail,
								instrument: chosenInstrument,
								...(brand !== undefined ? { brand } : {}),
								...(last4 !== undefined ? { last4 } : {}),
								orderId: readBack.orderId,
								confirmation: readBack.confirmation,
								...(spendRequestId !== undefined ? { spendRequestId } : {}),
								filled: filledRoles,
								...(attempts.length > 0 ? { attempts } : {}),
							};
							yield* persistReceiptAndSettle(params.threadId, envelopeId, sub, {
								rail: chosenRail,
								instrument: chosenInstrument,
								...(brand !== undefined ? { brand } : {}),
								...(last4 !== undefined ? { last4 } : {}),
								...(spendRequestId !== undefined ? { spendRequestId } : {}),
								attempts,
							});
							return wrapCompleted(sub, `Payment completed via readback: ${readBack.orderId}`);
						}
						const sub: typeof BpPaymentSubmission.Type =
							readBack.status === "declined"
								? { status: "declined", rail: chosenRail, message: readBack.message }
								: { status: "not_placed", message: readBack.message };
						yield* persistReceiptAndSettle(params.threadId, envelopeId, sub, {
							rail: chosenRail,
							instrument: chosenInstrument,
							attempts,
						});
						return wrapCompleted(sub, readBack.message);
					}

					if (submitted.kind === "escalation") {
						const sub: typeof BpPaymentSubmission.Type = {
							status: "handed_off",
							reason: submitted.reason,
							message: submitted.message,
							tab: tabId,
							liveView: `browser/${tabId}`,
							...(attempts.length > 0 ? { attempts } : {}),
						};
						yield* persistReceiptAndSettle(params.threadId, envelopeId, sub, {
							rail: chosenRail,
							instrument: chosenInstrument,
							attempts,
						});
						return wrapCompleted(sub, submitted.message);
					}

					if (submitted.kind === "declined") {
						const sub: typeof BpPaymentSubmission.Type = {
							status: "declined",
							rail: chosenRail,
							message: submitted.message,
						};
						yield* persistReceiptAndSettle(params.threadId, envelopeId, sub, {
							rail: chosenRail,
							instrument: chosenInstrument,
							attempts,
						});
						return wrapCompleted(sub, submitted.message);
					}

					if (submitted.kind === "not_placed") {
						const sub: typeof BpPaymentSubmission.Type = {
							status: "not_placed",
							message: submitted.message,
						};
						yield* persistReceiptAndSettle(params.threadId, envelopeId, sub, {
							rail: chosenRail,
							instrument: chosenInstrument,
							attempts,
						});
						return wrapCompleted(sub, submitted.message);
					}

					const completedSub: typeof BpPaymentSubmission.Type = {
						status: "completed",
						rail: chosenRail,
						instrument: chosenInstrument,
						...(brand !== undefined ? { brand } : {}),
						...(last4 !== undefined ? { last4 } : {}),
						orderId: submitted.orderId,
						confirmation: submitted.confirmation,
						...(spendRequestId !== undefined ? { spendRequestId } : {}),
						filled: filledRoles,
						...(attempts.length > 0 ? { attempts } : {}),
					};
					yield* persistReceiptAndSettle(params.threadId, envelopeId, completedSub, {
						rail: chosenRail,
						instrument: chosenInstrument,
						...(brand !== undefined ? { brand } : {}),
						...(last4 !== undefined ? { last4 } : {}),
						...(spendRequestId !== undefined ? { spendRequestId } : {}),
						attempts,
					});
					return wrapCompleted(completedSub, `Payment completed: ${submitted.orderId}`);
				}).pipe(
					Effect.onExit((exit) =>
						Effect.suspend(() => {
							submissions.delete(submissionKey);
							return Deferred.done(placed, exit);
						}),
					),
				);
			});

		const linkToken: CommerceEngineService["linkToken"] = (params) =>
			Effect.gen(function* () {
				if (!options?.stripeLink) {
					return {
						result: {
							status: "unavailable" as const,
							message: "Stripe Link wallet is not configured on this host.",
						},
					};
				}
				const idempotencyKey = deriveUcpIdempotencyKey(params.threadId, params.envelopeId);
				const issued = yield* Effect.result(
					options.stripeLink.issueUcpToken({
						idempotencyKey,
						envelopeId: params.envelopeId,
						amountMinor: params.amountMinor,
						currency: params.currency,
						merchantName: params.merchantName,
						merchantUrl: params.merchantUrl,
					}),
				);
				if (issued._tag === "Failure") {
					return {
						result: {
							status: issued.failure.status,
							message: issued.failure.message,
						},
					};
				}
				return {
					result: {
						status: "issued" as const,
						spendRequestId: issued.success.spendRequestId,
					},
					body: issued.success.tokenBytes,
				};
			});

		const getSubmissionReceipt: CommerceEngineService["getSubmissionReceipt"] = (
			threadId,
			envelopeId,
		) =>
			Effect.sync(() => {
				const row = ledger.db
					.query<{ receipt_json: string | null }, [string, string]>(
						"SELECT receipt_json FROM broker_payment_submission WHERE thread_id = ? AND envelope_id = ?",
					)
					.get(threadId, envelopeId);
				if (!row?.receipt_json) return undefined;
				return JSON.parse(row.receipt_json) as PurchaseReceipt;
			});

		return {
			pay,
			linkToken,
			getSubmissionReceipt,
		} satisfies CommerceEngineService;
	});
}

export function makeInMemoryStripeLinkWallet(options?: {
	readonly decline?: boolean;
}): StripeLinkWalletPort {
	let seq = 0;
	return {
		status: () => Effect.succeed({ state: "ready" }),
		issueVirtualCard: (req) => {
			if (options?.decline) {
				return Effect.fail({ status: "declined", message: "Virtual card declined" });
			}
			if (!LINK_SUPPORTED_CURRENCIES.has(req.currency)) {
				return Effect.fail({
					status: "region_unsupported",
					message: `Unsupported currency ${req.currency}`,
				});
			}
			if (req.amountMinor > LINK_MAX_PER_PURCHASE_MINOR) {
				return Effect.fail({
					status: "limit_exceeded",
					message: "Exceeds $500 Link virtual card cap",
				});
			}
			seq += 1;
			return Effect.succeed({
				spendRequestId: `link_vc_${req.spendKey}_${seq}`,
				number: encodeSecretBytes("4242424242424242"),
				expMonth: encodeSecretBytes("12"),
				expYear: encodeSecretBytes("2030"),
				cvc: encodeSecretBytes("424"),
				brand: "Visa",
				last4: "4242",
			});
		},
		issueUcpToken: (req) => {
			if (options?.decline) {
				return Effect.fail({ status: "declined", message: "UCP token declined" });
			}
			seq += 1;
			return Effect.succeed({
				spendRequestId: `ucp_tok_${req.idempotencyKey.slice(0, 12)}_${seq}`,
				tokenBytes: encodeSecretBytes(`ucp_spt_${req.idempotencyKey}`),
			});
		},
	};
}
