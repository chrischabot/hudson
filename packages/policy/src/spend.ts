import type { Database } from "bun:sqlite";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { derivedKey, derivedKeyDigest, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import {
	type InteractionId,
	NonNegativeInt,
	PositiveInt,
	type PreauthorisationId,
	StopBudgetId,
} from "@hudson/protocol/ids";
import { stored } from "@hudson/protocol/schema";
import type { PurchaseView } from "@hudson/shared/conversation";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import type { OutboxSettlement } from "@hudson/shared/outbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type GuardScope, matchingSpend } from "./rules.ts";
import {
	type Cap,
	ISO_CURRENCY_RE,
	type MoneyAmount,
	type OwnerSettings,
	type Preauthorisation,
	SHA256_HEX_RE,
	type SpendPreauthorisation,
} from "./types.ts";

type BudgetWindowKind = Cap["window"] | "week" | "ever" | "per_action" | "lifetime";

type SpendState = "started" | "settled" | "failed" | "unknown";

const BUDGET_COST_DESCRIPTION =
	"A pause stops an agent in the middle of its work, possibly one that was about to finish.";

export class SpendError extends Schema.TaggedError<SpendError>()("SpendError", {
	code: Schema.Literals([
		"invalid_amount",
		"invalid_currency",
		"invalid_window",
		"invalid_budget",
		"invalid_envelope",
		"invalid_settlement",
		"terms_mismatch",
		"not_found",
		"settlement_conflict",
		"storage_error",
	]),
	message: Schema.String,
}) {}

interface BudgetScope {
	readonly thread: string;
	readonly project?: string;
	readonly staff?: string;
	readonly chief?: string;
}

export interface PaymentTerms {
	readonly merchant?: string;
	readonly what?: string;
	readonly amount?: MoneyAmount;
	readonly instrument?: string;
}

export interface Payment extends PaymentTerms {
	readonly effectKey: string;
	readonly thread: string;
	readonly agent: string;
	readonly project?: string;
	readonly role?: string;
	readonly seat?: string;
	readonly roleInstance?: string;
	readonly workItem?: string;
	readonly staff?: string;
	readonly chief?: string;
	readonly runId?: string;
}

type MoneyCap = Extract<Cap, { readonly unit: "money" }>;

interface PreauthorisationUsage {
	readonly preauthId: PreauthorisationId;
	readonly usedMinor: number;
	readonly currency: string;
	readonly window: "day" | "week" | "month" | "ever";
	readonly startsAt: string;
	readonly endsAt?: string;
}

export type SpendDecision =
	| { readonly kind: "confirm" }
	| { readonly kind: "budget"; readonly cap: MoneyCap }
	| {
			readonly kind: "covered";
			readonly authorisedBy: string;
			readonly state: SpendState;
			readonly notify: readonly MoneyCap[];
			readonly created?: boolean;
			readonly reservationToken?: string;
	  };

export type CapChange = Omit<Cap, "limit"> & {
	readonly limit: number | null;
	readonly currency?: string;
};

interface BudgetEvent {
	readonly cap: Cap;
	readonly window: string;
	readonly at: number;
}

interface BudgetResumeHint {
	readonly method: "caps.set";
	readonly cap: Cap;
	readonly rev: number;
}

interface BudgetStateSummary {
	readonly status: "running" | "suspended";
	readonly reason: "budget" | null;
	readonly withholdWakes: boolean;
	readonly rev: number;
	readonly paused: readonly string[];
	readonly events: readonly BudgetEvent[];
	readonly cost: string;
	readonly resume: readonly BudgetResumeHint[];
}

const NonEmptyTrimmedString = Schema.String.pipe(
	Schema.check(Schema.makeFilter((value: string) => value.trim().length > 0)),
);

function isStrictHttpsUrl(value: string): boolean {
	if (value.trim() !== value || /\s/u.test(value)) return false;
	try {
		const parsed = new URL(value);
		return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
	} catch {
		return false;
	}
}

function isStrictHttpOrigin(value: string): boolean {
	if (value.trim() !== value || /\s/u.test(value)) return false;
	try {
		const parsed = new URL(value);
		return (
			(parsed.protocol === "https:" || parsed.protocol === "http:") &&
			parsed.username === "" &&
			parsed.password === "" &&
			parsed.origin === value
		);
	} catch {
		return false;
	}
}

const StrictHttpsUrlSchema = Schema.String.pipe(Schema.check(Schema.makeFilter(isStrictHttpsUrl)));

const StrictOriginSchema = Schema.String.pipe(Schema.check(Schema.makeFilter(isStrictHttpOrigin)));

const PurchaseMerchantSchema = stored({
	name: NonEmptyTrimmedString,
	domain: NonEmptyTrimmedString,
	profileUrl: Schema.optionalKey(StrictHttpsUrlSchema),
});

const PurchaseItemSchema = stored({
	id: NonEmptyTrimmedString,
	title: NonEmptyTrimmedString,
	quantity: PositiveInt,
	unitMinor: NonNegativeInt,
});

const PurchaseTotalsSchema = stored({
	subtotalMinor: NonNegativeInt,
	shippingMinor: NonNegativeInt,
	taxMinor: NonNegativeInt,
	feesMinor: NonNegativeInt,
	totalMinor: NonNegativeInt,
	currency: Schema.String.pipe(Schema.check(Schema.isPattern(ISO_CURRENCY_RE))),
});

const PurchaseShipToSchema = stored({
	label: NonEmptyTrimmedString,
	addressSha256: Schema.String.pipe(Schema.check(Schema.isPattern(SHA256_HEX_RE))),
});

const PurchasePageSchema = stored({
	origin: StrictOriginSchema,
	screenshotSha256: Schema.String.pipe(Schema.check(Schema.isPattern(SHA256_HEX_RE))),
	extractedBy: Schema.Literals(["code", "model_read"]),
	modelRead: Schema.optionalKey(Schema.Array(NonEmptyTrimmedString)),
});

const PurchaseQuoteSchema = stored({
	merchant: PurchaseMerchantSchema,
	items: Schema.Array(PurchaseItemSchema).pipe(Schema.check(Schema.isMinLength(1))),
	totals: PurchaseTotalsSchema,
	shipTo: Schema.optionalKey(PurchaseShipToSchema),
	delivery: Schema.optionalKey(NonEmptyTrimmedString),
	cancellation: Schema.optionalKey(NonEmptyTrimmedString),
	checkoutId: Schema.optionalKey(NonEmptyTrimmedString),
	page: Schema.optionalKey(PurchasePageSchema),
	defaultsUsed: Schema.Array(NonEmptyTrimmedString),
	merchantExpiresAt: Schema.optionalKey(NonNegativeInt),
});

type PurchaseQuote = Schema.Schema.Type<typeof PurchaseQuoteSchema>;

const PurchaseEnvelopeSchema = stored({
	merchant: PurchaseMerchantSchema,
	items: Schema.Array(PurchaseItemSchema).pipe(Schema.check(Schema.isMinLength(1))),
	totals: PurchaseTotalsSchema,
	shipTo: Schema.optionalKey(PurchaseShipToSchema),
	delivery: Schema.optionalKey(NonEmptyTrimmedString),
	cancellation: Schema.optionalKey(NonEmptyTrimmedString),
	checkoutId: Schema.optionalKey(NonEmptyTrimmedString),
	page: Schema.optionalKey(PurchasePageSchema),
	defaultsUsed: Schema.Array(NonEmptyTrimmedString),
	merchantExpiresAt: Schema.optionalKey(NonNegativeInt),
	envelopeId: Schema.String.pipe(
		Schema.check(Schema.isPattern(/^pe_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u)),
	),
	digest: Schema.String.pipe(Schema.check(Schema.isPattern(SHA256_HEX_RE))),
});

type PurchaseEnvelope = Schema.Schema.Type<typeof PurchaseEnvelopeSchema>;

const SettlementKindSchema = Schema.Literals(["done", "failed", "unknown", "abandoned"]);

function derivePrefixedUlid(
	prefix: string,
	timestampMs: number,
	...parts: readonly string[]
): string {
	return `${prefix}${encodeUlidFromParts(timestampMs, derivedKeyDigest(...parts))}`;
}

function safeAddMinor(left: number, right: number): number {
	if (!Number.isSafeInteger(left) || left < 0 || !Number.isSafeInteger(right) || right < 0) {
		throw new SpendError({
			code: "invalid_amount",
			message: "Minor unit addition requires non-negative safe integers.",
		});
	}
	if (left > Number.MAX_SAFE_INTEGER - right) {
		throw new SpendError({
			code: "invalid_amount",
			message: "Minor unit sum exceeds safe integer bounds.",
		});
	}
	return left + right;
}

function assertValidCurrency(currency: string): void {
	if (!ISO_CURRENCY_RE.test(currency)) {
		throw new SpendError({
			code: "invalid_currency",
			message: `Invalid ISO-4217 currency code: ${currency}`,
		});
	}
}

function assertValidMinorAmount(amount: MoneyAmount): void {
	if (!Number.isSafeInteger(amount.minor) || amount.minor < 0) {
		throw new SpendError({
			code: "invalid_amount",
			message: `Payment minor units must be a non-negative safe integer, received ${String(amount.minor)}`,
		});
	}
	assertValidCurrency(amount.currency);
}

function computePurchaseEnvelopeDigest(
	quote: Pick<PurchaseQuote, "merchant" | "items" | "totals" | "shipTo">,
): string {
	return sha256Hex(
		canonicalBytes({
			merchant: quote.merchant,
			items: quote.items,
			totals: quote.totals,
			...(quote.shipTo !== undefined ? { shipTo: quote.shipTo } : {}),
		}),
	);
}

export function buildPurchaseEnvelope(
	raw: unknown,
	intent: { readonly id: string; readonly createdAt: number },
): PurchaseEnvelope {
	let quote: PurchaseQuote;
	try {
		quote = Schema.decodeUnknownSync(PurchaseQuoteSchema)(raw);
	} catch (error) {
		throw new SpendError({
			code: "invalid_envelope",
			message: error instanceof Error ? error.message : String(error),
		});
	}
	let computedSubtotal = 0;
	for (const item of quote.items) {
		const line = item.quantity * item.unitMinor;
		if (!Number.isSafeInteger(line)) {
			throw new SpendError({
				code: "invalid_amount",
				message: "Purchase line item exceeds safe integer bounds",
			});
		}
		computedSubtotal = safeAddMinor(computedSubtotal, line);
	}
	const digest = computePurchaseEnvelopeDigest(quote);
	const envelopeId = derivePrefixedUlid(
		"pe_",
		intent.createdAt,
		"hudson/purchase-envelope/v1",
		intent.id,
		digest,
	);
	return {
		...quote,
		envelopeId,
		digest,
	};
}

export function verifyPurchaseEnvelope(envelope: PurchaseEnvelope): boolean {
	try {
		Schema.decodeUnknownSync(PurchaseEnvelopeSchema)(envelope);
	} catch {
		return false;
	}
	const expected = computePurchaseEnvelopeDigest(envelope);
	return expected === envelope.digest;
}

function moneyFormatter(locale: string, currency: string): (minor: number) => string {
	const formatter = new Intl.NumberFormat(locale, { style: "currency", currency });
	const scale = 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2);
	return (minor: number) => formatter.format(minor / scale);
}

function formatMinorMoney(amount: MoneyAmount, locale = "en-US"): string {
	assertValidMinorAmount(amount);
	return moneyFormatter(locale, amount.currency)(amount.minor);
}

export function paymentLabels(
	destination?: string,
	amount?: MoneyAmount,
): { readonly title: string; readonly offer?: string } {
	const merchant = destination?.replace(/^merchant:/u, "") || "the merchant";
	if (amount === undefined) return { title: `Pay ${merchant} (amount unavailable)` };
	const price = formatMinorMoney(amount);
	return {
		title: `Pay ${price} to ${merchant}`,
		offer: `Allow payments of up to ${price} to ${merchant} in this thread.`,
	};
}

export function purchaseView(
	envelope: PurchaseEnvelope,
	options: {
		readonly locale: string;
		readonly previous?: {
			readonly totals: { readonly totalMinor: number; readonly currency: string };
		};
		readonly screenshot?: { readonly mediaType: string };
	},
): PurchaseView {
	const { merchant, items, totals, shipTo, page, delivery, cancellation, defaultsUsed } = envelope;
	const fmt = moneyFormatter(options.locale, totals.currency);
	return {
		merchant: merchant.name,
		items: items.map(({ title, quantity, unitMinor }) => ({
			title,
			quantity,
			unit: fmt(unitMinor),
		})),
		totals: [
			{ label: "Subtotal", value: fmt(totals.subtotalMinor) },
			{ label: "Shipping", value: fmt(totals.shippingMinor) },
			{ label: "Tax", value: fmt(totals.taxMinor) },
			{ label: "Fees", value: fmt(totals.feesMinor) },
		],
		total: fmt(totals.totalMinor),
		...(shipTo !== undefined ? { shipTo: shipTo.label } : {}),
		...(delivery !== undefined ? { delivery } : {}),
		...(cancellation !== undefined ? { cancellation } : {}),
		defaultsUsed,
		modelRead: page?.extractedBy === "model_read" ? (page.modelRead ?? ["Checkout page"]) : [],
		...(options.screenshot !== undefined && page !== undefined
			? {
					screenshot: {
						hash: page.screenshotSha256,
						mediaType: options.screenshot.mediaType,
					},
				}
			: {}),
		...(options.previous !== undefined
			? {
					previous: {
						total: moneyFormatter(
							options.locale,
							options.previous.totals.currency,
						)(options.previous.totals.totalMinor),
					},
				}
			: {}),
	};
}

function budgetRunKey(thread: string, run: string): string {
	return canonicalJson([thread, run]);
}

function budgetApplies(cap: Pick<Cap, "scope">, scope: BudgetScope): boolean {
	const { kind, ref } = cap.scope;
	if (kind === "account") return true;
	if (kind === "chief" && ref === undefined) return scope.chief !== undefined;
	if (ref === undefined) return false;
	return ref === scope[kind];
}

export function budgetWindow(window: BudgetWindowKind, now: number, runStarted?: number): number {
	if (window === "total" || window === "ever" || window === "lifetime" || window === "per_action") {
		return 0;
	}
	if (window === "run") {
		if (runStarted === undefined || !Number.isSafeInteger(runStarted) || runStarted < 0) {
			throw new SpendError({
				code: "invalid_window",
				message: "Run budget needs the start of the current run.",
			});
		}
		return runStarted;
	}
	const date = new Date(now);
	if (window === "hour") {
		date.setUTCMinutes(0, 0, 0);
	} else {
		date.setUTCHours(0, 0, 0, 0);
	}
	if (window === "week") {
		date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
	}
	if (window === "month") {
		date.setUTCDate(1);
	}
	return date.getTime();
}

export function budgetWindowEnd(window: BudgetWindowKind, now: number): string | undefined {
	if (
		window === "total" ||
		window === "run" ||
		window === "ever" ||
		window === "lifetime" ||
		window === "per_action"
	) {
		return undefined;
	}
	const end = new Date(budgetWindow(window, now));
	if (window === "hour") {
		end.setUTCHours(end.getUTCHours() + 1);
	} else if (window === "month") {
		end.setUTCMonth(end.getUTCMonth() + 1);
	} else {
		end.setUTCDate(end.getUTCDate() + (window === "week" ? 7 : 1));
	}
	return end.toISOString();
}

function validateCap(cap: Cap): void {
	try {
		Schema.decodeUnknownSync(StopBudgetId)(cap.id);
	} catch {
		throw new SpendError({
			code: "invalid_budget",
			message: `Invalid stop budget id: ${String(cap.id)}`,
		});
	}
	if (
		!["thread", "staff", "project", "chief", "account"].includes(cap.scope.kind) ||
		(!["chief", "account"].includes(cap.scope.kind) && !cap.scope.ref)
	) {
		throw new SpendError({ code: "invalid_budget", message: "Invalid budget scope." });
	}
	if (
		!["notify", "pause"].includes(cap.action) ||
		!["total", "run", "hour", "day", "month"].includes(cap.window) ||
		!["credits", "tokens", "money", "wakes", "runs_without_progress"].includes(cap.unit)
	) {
		throw new SpendError({ code: "invalid_budget", message: "Invalid budget." });
	}
	if (
		!Number.isFinite(cap.limit) ||
		cap.limit < 0 ||
		(cap.unit !== "credits" && !Number.isSafeInteger(cap.limit))
	) {
		throw new SpendError({ code: "invalid_budget", message: "Invalid budget limit." });
	}
	if (cap.unit === "money" && !ISO_CURRENCY_RE.test(cap.currency)) {
		throw new SpendError({
			code: "invalid_currency",
			message: "A money budget requires its ISO-4217 currency.",
		});
	}
}

export function replaceBudget(
	caps: readonly Cap[],
	input: CapChange,
): { readonly caps: readonly Cap[]; readonly before?: Cap; readonly after?: Cap } {
	const index = caps.findIndex((existing) => existing.id === input.id);
	const before = index >= 0 ? caps[index] : undefined;
	const next = [...caps];
	let after: Cap | undefined;
	if (input.limit === null) {
		try {
			Schema.decodeUnknownSync(StopBudgetId)(input.id);
		} catch {
			throw new SpendError({
				code: "invalid_budget",
				message: `Invalid stop budget id: ${String(input.id)}`,
			});
		}
		if (index >= 0) next.splice(index, 1);
	} else {
		const built: Cap =
			input.unit === "money"
				? {
						id: input.id,
						scope: input.scope,
						window: input.window,
						action: input.action,
						unit: "money",
						currency: input.currency ?? (before?.unit === "money" ? before.currency : ""),
						limit: input.limit,
					}
				: {
						id: input.id,
						scope: input.scope,
						window: input.window,
						action: input.action,
						unit: input.unit,
						limit: input.limit,
					};
		validateCap(built);
		after = built;
		if (index < 0) next.push(built);
		else next[index] = built;
	}
	return {
		caps: next,
		...(before !== undefined ? { before } : {}),
		...(after !== undefined ? { after } : {}),
	};
}

export function budgetRequiresOwnerEntry(before: Cap | undefined, after: CapChange): boolean {
	if (!before) return false;
	if (
		after.limit === null ||
		after.limit > before.limit ||
		(before.action === "pause" && after.action !== "pause")
	) {
		return true;
	}
	if (
		before.unit !== after.unit ||
		(before.unit === "money" && before.currency !== after.currency)
	) {
		return true;
	}
	if (
		before.unit === "runs_without_progress" ||
		before.window === after.window ||
		after.window === "total"
	) {
		return false;
	}
	if (before.window === "run" || after.window === "run") return true;
	const windows = ["hour", "day", "month", "total"];
	return windows.indexOf(after.window) < windows.indexOf(before.window);
}

const SPEND_SQL_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS policy_spends (
	effect_key TEXT PRIMARY KEY NOT NULL,
	thread TEXT NOT NULL,
	agent TEXT NOT NULL,
	project TEXT,
	merchant TEXT,
	what TEXT,
	amount INTEGER,
	currency TEXT,
	instrument TEXT,
	authorised_by TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('started', 'settled', 'failed', 'unknown')),
	receipt_digest TEXT,
	started_at TEXT NOT NULL,
	settled_at TEXT,
	staff TEXT,
	chief TEXT,
	run_id TEXT,
	seat TEXT,
	role_instance TEXT,
	work_item TEXT,
	reservation_token TEXT,
	committed_to_run INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS policy_spend_holders (
	effect_key TEXT NOT NULL,
	holder_token TEXT NOT NULL,
	PRIMARY KEY (effect_key, holder_token)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_policy_spends_started
	ON policy_spends (started_at, effect_key);

CREATE INDEX IF NOT EXISTS idx_policy_spends_auth
	ON policy_spends (authorised_by, currency, state, started_at);

CREATE INDEX IF NOT EXISTS idx_policy_spends_project
	ON policy_spends (project, state, started_at);

CREATE TABLE IF NOT EXISTS policy_budget_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	cap_id TEXT NOT NULL,
	window_key TEXT NOT NULL,
	definition TEXT NOT NULL,
	at_ms INTEGER NOT NULL,
	cleared_ms INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_budget_events_open
	ON policy_budget_events (cap_id, window_key, definition)
	WHERE cleared_ms IS NULL;

CREATE TABLE IF NOT EXISTS policy_budget_observations (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	source_id TEXT NOT NULL UNIQUE,
	thread TEXT NOT NULL,
	project TEXT,
	staff TEXT,
	chief TEXT,
	run_id TEXT NOT NULL,
	at_ms INTEGER NOT NULL,
	kind TEXT NOT NULL,
	body TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_budget_obs_thread
	ON policy_budget_observations (thread, kind, at_ms);

CREATE INDEX IF NOT EXISTS idx_policy_budget_obs_project
	ON policy_budget_observations (project, kind, at_ms);

CREATE TABLE IF NOT EXISTS policy_spend_audit_outbox (
	key TEXT PRIMARY KEY NOT NULL,
	effect_key TEXT NOT NULL,
	payload TEXT NOT NULL,
	created_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_effect_settlements (
	effect_key TEXT PRIMARY KEY NOT NULL,
	thread TEXT NOT NULL,
	identity TEXT NOT NULL,
	body TEXT NOT NULL,
	digest TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_effect_settlement_delivery (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	effect_key TEXT NOT NULL,
	state TEXT NOT NULL,
	body TEXT NOT NULL,
	delivered INTEGER NOT NULL DEFAULT 0
) STRICT;
`;

export function ensureSpendSchema(db: Database): void {
	db.exec(SPEND_SQL_SCHEMA_V1);
}

export function releaseSpendReservationInTxSync(
	db: Database,
	effectKey: string,
	options?: { readonly reservationToken?: string },
): boolean {
	// invariant(L3-B1/L3-B2/R1-C): release deletes only an undispatched, uncommitted 'started' reservation with no remaining holders and no effect journal row
	const row = db
		.query<
			{
				readonly state: SpendState;
				readonly reservation_token: string | null;
				readonly committed_to_run: number;
			},
			[string]
		>("SELECT state, reservation_token, committed_to_run FROM policy_spends WHERE effect_key = ?")
		.get(effectKey);
	if (!row) return false;
	if (row.state !== "started") return false;
	if (row.committed_to_run !== 0) {
		if (options?.reservationToken !== undefined) {
			db.query("DELETE FROM policy_spend_holders WHERE effect_key = ? AND holder_token = ?").run(
				effectKey,
				options.reservationToken,
			);
		}
		return false;
	}
	const hasJournalTable =
		db
			.query<{ ok: number }, []>(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'policy_effect_journal'",
			)
			.get() !== null;
	if (hasJournalTable) {
		const startedInJournal =
			db
				.query<{ ok: number }, [string]>(
					"SELECT 1 AS ok FROM policy_effect_journal WHERE effect_key = ? LIMIT 1",
				)
				.get(effectKey) !== null;
		if (startedInJournal) return false;
	}
	if (options?.reservationToken !== undefined) {
		const removedHolder = db
			.query("DELETE FROM policy_spend_holders WHERE effect_key = ? AND holder_token = ?")
			.run(effectKey, options.reservationToken);
		const matchedLegacyToken = row.reservation_token === options.reservationToken;
		if (removedHolder.changes === 0 && !matchedLegacyToken) {
			return false;
		}
		const remaining =
			db
				.query<{ count: number }, [string]>(
					"SELECT COUNT(*) AS count FROM policy_spend_holders WHERE effect_key = ?",
				)
				.get(effectKey)?.count ?? 0;
		if (remaining > 0) {
			if (matchedLegacyToken) {
				db.query(
					"UPDATE policy_spends SET reservation_token = NULL WHERE effect_key = ? AND reservation_token = ?",
				).run(effectKey, options.reservationToken);
			}
			return false;
		}
		const deleted = db
			.query(
				"DELETE FROM policy_spends WHERE effect_key = ? AND state = 'started' AND committed_to_run = 0",
			)
			.run(effectKey);
		return deleted.changes === 1;
	}
	db.query("DELETE FROM policy_spend_holders WHERE effect_key = ?").run(effectKey);
	const deleted = db
		.query(
			"DELETE FROM policy_spends WHERE effect_key = ? AND state = 'started' AND committed_to_run = 0",
		)
		.run(effectKey);
	return deleted.changes === 1;
}

function commitSpendForRunInTxSync(db: Database, effectKey: string): boolean {
	// invariant(R1-C): once any evaluation clears a reservation to run, mark committed_to_run atomically so peer interrupt or deny cannot delete it
	const updated = db
		.query(
			"UPDATE policy_spends SET committed_to_run = 1 WHERE effect_key = ? AND state = 'started'",
		)
		.run(effectKey);
	db.query("DELETE FROM policy_spend_holders WHERE effect_key = ?").run(effectKey);
	return updated.changes === 1;
}

export function clearBudgetCrossingsInTxSync(db: Database, capId: string, nowMs: number): void {
	db.query(
		"UPDATE policy_budget_events SET cleared_ms = ? WHERE cap_id = ? AND cleared_ms IS NULL",
	).run(nowMs, capId);
}

interface SpendRow {
	readonly effect_key: string;
	readonly thread: string;
	readonly agent: string;
	readonly project: string | null;
	readonly merchant: string | null;
	readonly what: string | null;
	readonly amount: number | null;
	readonly currency: string | null;
	readonly instrument: string | null;
	readonly authorised_by: string;
	readonly state: SpendState;
	readonly receipt_digest: string | null;
	readonly started_at: string;
	readonly settled_at: string | null;
	readonly staff: string | null;
	readonly seat: string | null;
	readonly role_instance: string | null;
	readonly work_item: string | null;
	readonly reservation_token: string | null;
	readonly committed_to_run: number;
}

interface SpendRecord {
	readonly effectKey: string;
	readonly thread: string;
	readonly agent: string;
	readonly state: SpendState;
	readonly startedAt: string;
	readonly authorisedBy: string;
	readonly project?: string;
	readonly merchant?: string;
	readonly what?: string;
	readonly amount?: MoneyAmount;
	readonly instrument?: string;
	readonly staff?: string;
	readonly seat?: string;
	readonly roleInstance?: string;
	readonly workItem?: string;
	readonly receiptDigest?: string;
	readonly settledAt?: string;
}

interface SpendAuditEntry {
	readonly key: string;
	readonly effectKey: string;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly createdMs: number;
}

interface SettlementDeliveryEntry {
	readonly seq: number;
	readonly effectKey: string;
	readonly state: string;
	readonly receipt: SettlementReceipt;
}

type ProgressEvidence =
	| { readonly kind: "workspace_checkpoint"; readonly previousTree: string; readonly tree: string }
	| { readonly kind: "work_item"; readonly previousState: string; readonly state: string }
	| { readonly kind: "effect"; readonly outcome: "done" | "failed" | "unknown" }
	| { readonly kind: "interaction_answered" | "owner_input" | "parent_result" };

type BudgetObservation = {
	readonly sourceId: string;
	readonly scope: BudgetScope;
	readonly runId: string;
	readonly at: number;
} & (
	| { readonly kind: "wake" }
	| { readonly kind: "run_ended"; readonly startedAt?: number }
	| { readonly kind: "progress"; readonly evidence: ProgressEvidence }
);

function countsAsProgress(evidence: ProgressEvidence): boolean {
	switch (evidence.kind) {
		case "workspace_checkpoint":
			return evidence.tree !== evidence.previousTree;
		case "work_item":
			return evidence.state !== evidence.previousState;
		case "effect":
			return evidence.outcome === "done";
		default:
			return true;
	}
}

interface SettlementMessage {
	readonly effectKey: string;
	readonly thread: string;
	readonly conversation: string | number;
	readonly task: string | number;
	readonly settlement: OutboxSettlement<unknown>;
}

interface SettlementReceipt {
	readonly effectKey: string;
	readonly thread: string;
	readonly conversation: string | number;
	readonly task: string | number;
	readonly state: OutboxSettlement<unknown>["kind"];
	readonly receiptDigest?: string;
	readonly at: string;
}

interface SpendLedgerPolicyContext {
	readonly settings: Pick<OwnerSettings, "caps" | "preauths">;
	readonly runStartedAt?: number;
	readonly otherHostMoney?: (
		cap: MoneyCap,
		period: { readonly from: string; readonly until?: string },
	) => number | undefined;
	readonly confirmationMatches?: (
		id: InteractionId,
		payment: Readonly<Payment>,
	) => Effect.Effect<boolean, SpendError>;
	readonly confirmationMatchesInTx?: (
		db: Database,
		id: InteractionId,
		payment: Readonly<Payment>,
	) => boolean;
}

interface CounterBudgetInput {
	readonly cap: Cap;
	readonly scope: BudgetScope;
	readonly runId: string;
	readonly now: number;
	readonly runStartedAt?: number;
}

interface CounterUsage {
	readonly consumed: number;
	readonly increment: number;
}

interface CounterDecisionResult {
	readonly cap: Cap;
	readonly window: string;
	readonly action: Cap["action"];
	readonly first: boolean;
}

interface BudgetDoctorRow {
	readonly code: string;
	readonly status: "ok" | "warn" | "fail" | "unknown";
	readonly detail: string;
}

interface SpendLedgerQuery {
	readonly scope: Cap["scope"];
	readonly from: string;
	readonly to: string;
	readonly groupBy: "thread" | "project" | "agent" | "staff" | "item" | "merchant" | "day";
	readonly limit?: number;
	readonly after?: SpendLedgerCursor;
}

interface SpendLedgerCursor {
	readonly startedAt: string;
	readonly effectKey: string;
}

interface SpendLedgerSummary {
	readonly charges: readonly {
		readonly key: string;
		readonly currency: string | null;
		readonly minor: number;
		readonly unpriced: number;
	}[];
	readonly payments: readonly SpendRecord[];
	readonly next?: SpendLedgerCursor;
}

interface BudgetHoldsPorts {
	readonly subjects: (
		scope: Cap["scope"] | undefined,
	) => Effect.Effect<readonly BudgetScope[], SpendError>;
	readonly suspension: (
		thread: string,
		set: boolean,
		requestId: string,
	) => Effect.Effect<void, SpendError>;
	readonly notice: (event: BudgetEvent, requestId: string) => Effect.Effect<void, SpendError>;
}

interface BudgetHoldsController {
	readonly beforeWake: (subject: BudgetScope) => Effect.Effect<Option.Option<"budget">, SpendError>;
	readonly reconcile: (scope?: Cap["scope"]) => Effect.Effect<void, SpendError>;
}

function rowToSpendRecord(row: SpendRow): SpendRecord {
	return {
		effectKey: row.effect_key,
		thread: row.thread,
		agent: row.agent,
		state: row.state,
		startedAt: row.started_at,
		authorisedBy: row.authorised_by,
		...(row.project !== null ? { project: row.project } : {}),
		...(row.merchant !== null ? { merchant: row.merchant } : {}),
		...(row.what !== null ? { what: row.what } : {}),
		...(row.amount !== null && row.currency !== null
			? { amount: { minor: row.amount, currency: row.currency } }
			: {}),
		...(row.instrument !== null ? { instrument: row.instrument } : {}),
		...(row.staff !== null ? { staff: row.staff } : {}),
		...(row.seat !== null ? { seat: row.seat } : {}),
		...(row.role_instance !== null ? { roleInstance: row.role_instance } : {}),
		...(row.work_item !== null ? { workItem: row.work_item } : {}),
		...(row.receipt_digest !== null ? { receiptDigest: row.receipt_digest } : {}),
		...(row.settled_at !== null ? { settledAt: row.settled_at } : {}),
	};
}

function appliesToPayment(cap: MoneyCap, payment: Payment): boolean {
	const { kind, ref } = cap.scope;
	if (kind === "account") return true;
	if (kind === "chief") {
		return payment.chief !== undefined
			? ref === undefined || ref === payment.chief
			: ref === payment.agent;
	}
	if (ref === undefined) return false;
	if (kind === "staff") return ref === (payment.staff ?? payment.agent);
	if (kind === "thread") return ref === payment.thread;
	if (kind === "project") return ref === payment.project;
	return false;
}

const scopeColumns: Readonly<Record<"thread" | "project" | "staff" | "chief", string>> = {
	thread: "thread",
	project: "project",
	staff: "coalesce(staff, agent)",
	chief: "coalesce(chief, agent)",
};

const groupColumns: Readonly<Record<SpendLedgerQuery["groupBy"], string>> = {
	thread: "thread",
	project: "project",
	agent: "agent",
	staff: "coalesce(staff, agent)",
	item: "work_item",
	merchant: "merchant",
	day: "substr(started_at, 1, 10)",
};

export interface PolicySpendService {
	readonly authorise: (
		payment: Payment,
		options?: {
			readonly confirmation?: InteractionId;
			readonly policy?: SpendLedgerPolicyContext;
			readonly readPolicyInTx?: (payment: Payment) => SpendLedgerPolicyContext;
		},
	) => Effect.Effect<SpendDecision, SpendError>;
	readonly settle: (
		effectKey: string,
		state: Exclude<SpendState, "started">,
		receiptDigest?: string,
	) => Effect.Effect<void, SpendError>;
	readonly release: (
		effectKey: string,
		options?: { readonly reservationToken?: string },
	) => Effect.Effect<boolean, SpendError>;
	readonly commitForRun: (effectKey: string) => Effect.Effect<boolean, SpendError>;
	readonly readSpend: (effectKey: string) => Effect.Effect<Option.Option<SpendRecord>, SpendError>;
	readonly readGrantUsage: (
		grant: SpendPreauthorisation,
		nowMs?: number,
	) => Effect.Effect<Option.Option<PreauthorisationUsage>, SpendError>;
	readonly readGrantUsageSync: (
		grant: SpendPreauthorisation,
		nowMs: number,
	) => PreauthorisationUsage | undefined;
	readonly readBudgetState: (
		caps: readonly Cap[],
		rev: number,
		scope: BudgetScope,
	) => Effect.Effect<BudgetStateSummary, SpendError>;
	readonly recordCapCrossing: (
		cap: Cap,
		window: string,
		currentCaps: readonly Cap[],
	) => Effect.Effect<"first" | "existing" | "stale", SpendError>;
	readonly governorCrossing: (
		cap: Cap,
		window: string,
		currentCaps: readonly Cap[],
	) => Effect.Effect<"first" | "existing" | "stale", SpendError>;
	readonly counterDecision: (params: {
		readonly input: CounterBudgetInput;
		readonly currentCaps: readonly Cap[];
		readonly usage?: (cap: Cap) => Effect.Effect<CounterUsage, SpendError>;
		readonly increment?: number;
	}) => Effect.Effect<Option.Option<CounterDecisionResult>, SpendError>;
	readonly makeBudgetHolds: (
		readCapsAndRev: () => Effect.Effect<
			{ readonly caps: readonly Cap[]; readonly rev: number },
			SpendError
		>,
		ports: BudgetHoldsPorts,
	) => Effect.Effect<BudgetHoldsController>;
	readonly clearBudgetCrossings: (capId: string) => Effect.Effect<void, SpendError>;
	readonly observeBudget: (observation: BudgetObservation) => Effect.Effect<void, SpendError>;
	readonly readCounterCap: (
		cap: Cap,
		active?: {
			readonly scope: BudgetScope;
			readonly runId: string;
			readonly runStartedAt?: number;
		},
	) => Effect.Effect<Option.Option<number>, SpendError>;
	readonly applySettlement: (
		message: SettlementMessage,
		requirePayment?: boolean,
	) => Effect.Effect<SettlementReceipt, SpendError>;
	readonly readSettlement: (
		thread: string,
		effectKey: string,
	) => Effect.Effect<Option.Option<SettlementReceipt>, SpendError>;
	readonly listPendingSettlementDeliveries: () => Effect.Effect<
		readonly SettlementDeliveryEntry[],
		SpendError
	>;
	readonly drainSettlementDeliveries: (
		send: (receipt: SettlementReceipt, requestId: string) => Effect.Effect<void, SpendError>,
	) => Effect.Effect<number, SpendError>;
	readonly queryLedger: (query: SpendLedgerQuery) => Effect.Effect<SpendLedgerSummary, SpendError>;
	readonly projectMoney: (
		project: string,
		period: {
			readonly from: number;
			readonly to: number;
			readonly thread?: string;
			readonly runId?: string;
		},
	) => Effect.Effect<readonly MoneyAmount[], SpendError>;
	readonly listAuditOutbox: () => Effect.Effect<readonly SpendAuditEntry[], SpendError>;
	readonly drainAuditOutbox: (
		publish: (entries: readonly SpendAuditEntry[]) => Effect.Effect<void, SpendError>,
	) => Effect.Effect<number, SpendError>;
	readonly budgetDoctor: (
		caps: readonly Cap[],
		options?: {
			readonly consumed?: (cap: Cap) => Effect.Effect<Option.Option<number>, SpendError>;
			readonly otherHostMoney?: (cap: MoneyCap) => Effect.Effect<Option.Option<number>, SpendError>;
		},
	) => Effect.Effect<BudgetDoctorRow, SpendError>;
}

interface PolicySpendConfig {
	readonly db: Database;
	readonly readPolicy?: (payment: Payment) => SpendLedgerPolicyContext;
}

export function makePolicySpendService(
	config: PolicySpendConfig,
): Effect.Effect<PolicySpendService> {
	return Effect.sync(() => {
		const { db } = config;
		ensureSpendSchema(db);

		const selectSpendStmt = db.prepare<SpendRow, [string]>(
			"SELECT * FROM policy_spends WHERE effect_key = ?",
		);
		const insertSpendStmt = db.prepare<
			unknown,
			[
				string,
				string,
				string,
				string | null,
				string | null,
				string | null,
				number | null,
				string | null,
				string | null,
				string,
				string,
				string | null,
				string | null,
				string | null,
				string | null,
				string | null,
				string | null,
				string,
			]
		>(
			"INSERT INTO policy_spends (effect_key, thread, agent, project, merchant, what, amount, currency, instrument, authorised_by, state, started_at, staff, chief, run_id, seat, role_instance, work_item, reservation_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const updateSpendStateStmt = db.prepare<
			unknown,
			[Exclude<SpendState, "started">, string | null, string, string]
		>(
			"UPDATE policy_spends SET state = ?, receipt_digest = ?, settled_at = ? WHERE effect_key = ?",
		);
		const insertCrossingStmt = db.prepare<{ id: number }, [string, string, string, number]>(
			"INSERT INTO policy_budget_events (cap_id, window_key, definition, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(cap_id, window_key, definition) WHERE cleared_ms IS NULL DO NOTHING RETURNING id",
		);
		const clearCrossingStmt = db.prepare<unknown, [number, string]>(
			"UPDATE policy_budget_events SET cleared_ms = ? WHERE cap_id = ? AND cleared_ms IS NULL",
		);
		const insertAuditOutboxStmt = db.prepare<unknown, [string, string, string, number]>(
			"INSERT OR IGNORE INTO policy_spend_audit_outbox (key, effect_key, payload, created_ms) VALUES (?, ?, ?, ?)",
		);
		const insertHolderStmt = db.prepare<unknown, [string, string]>(
			"INSERT INTO policy_spend_holders (effect_key, holder_token) VALUES (?, ?)",
		);
		const deleteHoldersStmt = db.prepare<unknown, [string]>(
			"DELETE FROM policy_spend_holders WHERE effect_key = ?",
		);
		const updateSpendAuthorisedByStmt = db.prepare<unknown, [string, string]>(
			"UPDATE policy_spends SET authorised_by = ? WHERE effect_key = ? AND state = 'started' AND committed_to_run = 0",
		);

		const recordCrossingSync = (cap: Cap, windowKey: string, nowMs: number): boolean => {
			const row = insertCrossingStmt.get(cap.id, windowKey, canonicalJson(cap), nowMs);
			return row !== null && row !== undefined;
		};

		const readGrantUsageSync = (
			grant: SpendPreauthorisation,
			nowMs: number,
			excludeEffectKey?: string,
		): PreauthorisationUsage | undefined => {
			const limit = grant.total;
			if (!limit || !ISO_CURRENCY_RE.test(limit.currency)) return undefined;
			const startsAt = new Date(budgetWindow(limit.per, nowMs)).toISOString();
			const endsAt = budgetWindowEnd(limit.per, nowMs);
			const sql = `SELECT amount, currency FROM policy_spends WHERE authorised_by = ? AND (currency = ? OR currency IS NULL) AND state <> 'failed' AND started_at >= ?${endsAt !== undefined ? " AND started_at < ?" : ""}${excludeEffectKey !== undefined ? " AND effect_key <> ?" : ""}`;
			const binds: string[] = [grant.id, limit.currency, startsAt];
			if (endsAt !== undefined) binds.push(endsAt);
			if (excludeEffectKey !== undefined) binds.push(excludeEffectKey);
			const rows = db
				.query<{ amount: number | null; currency: string | null }, string[]>(sql)
				.all(...binds);
			let used = 0;
			for (const row of rows) {
				if (row.amount === null || row.currency === null) return undefined;
				used = safeAddMinor(used, row.amount);
			}
			return {
				preauthId: grant.id,
				usedMinor: used,
				currency: limit.currency,
				window: limit.per,
				startsAt,
				...(endsAt !== undefined ? { endsAt } : {}),
			};
		};

		const readMoneyCapUsageSync = (
			cap: MoneyCap,
			period: {
				readonly from: string;
				readonly until?: string;
				readonly run?: { readonly thread: string; readonly id?: string };
			},
			chief?: string,
			excludeEffectKey?: string,
		): { readonly minor: number; readonly unpriced: number } | undefined => {
			const { kind, ref } = cap.scope;
			const subject = ref ?? (kind === "chief" ? chief : undefined);
			if (kind !== "account" && subject === undefined) return undefined;
			if (cap.window === "run" && period.run === undefined) return undefined;
			const scopeClause = kind === "account" ? "" : ` AND ${scopeColumns[kind]} = ?`;
			const run = period.run;
			const runIds =
				run?.id !== undefined ? [run.id, run.id.replace(/^entry:(?=[0-9]+$)/u, "")] : undefined;
			const sql = `SELECT amount, currency FROM policy_spends WHERE state <> 'failed' AND (currency = ? OR currency IS NULL) AND started_at >= ?${scopeClause}${period.until !== undefined ? " AND started_at < ?" : ""}${run !== undefined ? " AND thread = ?" : ""}${runIds !== undefined ? " AND (run_id IN (?, ?) OR run_id IS NULL)" : ""}${excludeEffectKey !== undefined ? " AND effect_key <> ?" : ""}`;
			const binds: string[] = [cap.currency, period.from];
			if (kind !== "account" && subject !== undefined) binds.push(subject);
			if (period.until !== undefined) binds.push(period.until);
			if (run !== undefined) binds.push(run.thread);
			if (runIds !== undefined) binds.push(runIds[0] ?? "", runIds[1] ?? "");
			if (excludeEffectKey !== undefined) binds.push(excludeEffectKey);
			const rows = db
				.query<{ amount: number | null; currency: string | null }, string[]>(sql)
				.all(...binds);
			let minor = 0;
			let unpriced = 0;
			for (const row of rows) {
				if (row.amount === null || row.currency === null) {
					unpriced++;
					continue;
				}
				minor = safeAddMinor(minor, row.amount);
			}
			return { minor, unpriced };
		};

		const captureAuditSync = (
			effectKey: string,
			state: Exclude<SpendState, "started">,
			nowMs: number,
		): void => {
			const row = selectSpendStmt.get(effectKey);
			if (!row || row.state !== state) return;
			const auditKey = derivedKey("hudson/spend.audit/v1", effectKey, state);
			const payload = canonicalJson({
				state: row.state,
				at: row.settled_at,
				thread: row.thread,
				agent: row.agent,
				project: row.project,
				merchant: row.merchant,
				what: row.what,
				minor: row.amount,
				currency: row.currency,
				instrument: row.instrument,
				authorisedBy: row.authorised_by,
				receiptDigest: row.receipt_digest,
			});
			insertAuditOutboxStmt.run(auditKey, effectKey, payload, nowMs);
		};

		const settleSync = (
			effectKey: string,
			state: Exclude<SpendState, "started">,
			digest: string | undefined,
			atIso: string,
			nowMs: number,
		): void => {
			const row = selectSpendStmt.get(effectKey);
			if (!row) {
				throw new SpendError({ code: "not_found", message: "Payment was never reserved." });
			}
			if (row.state === state && row.receipt_digest === (digest ?? null)) return;
			if (row.state !== "started" && row.state !== "unknown") {
				throw new SpendError({
					code: "settlement_conflict",
					message: "Payment already has a different settlement.",
				});
			}
			updateSpendStateStmt.run(state, digest ?? null, atIso, effectKey);
			deleteHoldersStmt.run(effectKey);
			captureAuditSync(effectKey, state, nowMs);
		};

		type ExistingReservationInspection =
			| { readonly kind: "none" }
			| { readonly kind: "committed"; readonly decision: SpendDecision }
			| { readonly kind: "uncommitted"; readonly row: SpendRow };

		const inspectExistingReservationSync = (
			payment: Payment,
			amount: MoneyAmount | undefined,
		): ExistingReservationInspection => {
			const existing = selectSpendStmt.get(payment.effectKey);
			if (!existing) return { kind: "none" };
			// invariant(L3-B1): a failed reservation must not satisfy reuse; treat as absent so retry re-authorises and reserves freshly
			if (existing.state === "failed") return { kind: "none" };
			if (
				existing.thread !== payment.thread ||
				existing.agent !== payment.agent ||
				existing.project !== (payment.project ?? null) ||
				existing.merchant !== (payment.merchant ?? null) ||
				existing.what !== (payment.what ?? null) ||
				existing.instrument !== (payment.instrument ?? null) ||
				existing.amount !== (amount?.minor ?? null) ||
				existing.currency !== (amount?.currency ?? null)
			) {
				throw new SpendError({
					code: "terms_mismatch",
					message: "Payment already reserved for different terms.",
				});
			}
			if (existing.state === "started" && existing.committed_to_run === 0) {
				return { kind: "uncommitted", row: existing };
			}
			return {
				kind: "committed",
				decision: {
					kind: "covered",
					authorisedBy: existing.authorised_by,
					state: existing.state,
					notify: [],
					created: false,
				},
			};
		};

		const authorise: PolicySpendService["authorise"] = (input, options) =>
			Effect.gen(function* () {
				const payment = structuredClone(input);
				const amount = payment.amount;
				if (amount !== undefined) {
					yield* Effect.try({
						try: () => assertValidMinorAmount(amount),
						catch: (error) =>
							error instanceof SpendError
								? error
								: new SpendError({
										code: "invalid_amount",
										message: error instanceof Error ? error.message : String(error),
									}),
					});
				}

				const confirmation = options?.confirmation;
				const initialPolicyCtx =
					options?.policy ?? options?.readPolicyInTx?.(payment) ?? config.readPolicy?.(payment);

				if (confirmation !== undefined && initialPolicyCtx?.confirmationMatches !== undefined) {
					const alreadyReserved = yield* Effect.try({
						try: () =>
							db
								.transaction(() => {
									const inspected = inspectExistingReservationSync(payment, amount);
									return inspected.kind === "committed" ? inspected.decision : undefined;
								})
								.immediate(),
						catch: (error) =>
							error instanceof SpendError
								? error
								: new SpendError({
										code: "storage_error",
										message: error instanceof Error ? error.message : String(error),
									}),
					});
					if (alreadyReserved !== undefined) return alreadyReserved;
					const matched = yield* initialPolicyCtx.confirmationMatches(confirmation, payment);
					if (!matched) return { kind: "confirm" as const };
				}

				const nowMs = yield* Clock.currentTimeMillis;

				return yield* Effect.try({
					try: () => {
						// invariant(03-effect-architecture/01 §Access 6): BEGIN IMMEDIATE serializes spend reservations and re-reads live policy inside the transaction
						const tx = db.transaction((): SpendDecision => {
							const existing = inspectExistingReservationSync(payment, amount);
							if (existing.kind === "committed") return existing.decision;
							const excludeEffectKey =
								existing.kind === "uncommitted" ? payment.effectKey : undefined;

							const livePolicy: SpendLedgerPolicyContext = options?.readPolicyInTx?.(payment) ??
								config.readPolicy?.(payment) ??
								options?.policy ?? {
									settings: { caps: [], preauths: [] as readonly Preauthorisation[] },
								};
							const policyCtx: SpendLedgerPolicyContext =
								options?.policy !== undefined &&
								options.readPolicyInTx === undefined &&
								config.readPolicy === undefined
									? options.policy
									: {
											...livePolicy,
											...(options?.policy?.runStartedAt !== undefined
												? { runStartedAt: options.policy.runStartedAt }
												: {}),
											...(options?.policy?.otherHostMoney !== undefined
												? { otherHostMoney: options.policy.otherHostMoney }
												: {}),
											...(options?.policy?.confirmationMatches !== undefined
												? { confirmationMatches: options.policy.confirmationMatches }
												: {}),
											...(options?.policy?.confirmationMatchesInTx !== undefined
												? { confirmationMatchesInTx: options.policy.confirmationMatchesInTx }
												: {}),
										};

							const scope: GuardScope = {
								thread: payment.thread,
								now: nowMs,
								...(payment.project !== undefined ? { project: payment.project } : {}),
								...(payment.role !== undefined ? { role: payment.role } : {}),
							};
							let authorisedBy: string | undefined;
							if (confirmation !== undefined) {
								if (policyCtx.confirmationMatchesInTx !== undefined) {
									if (!policyCtx.confirmationMatchesInTx(db, confirmation, payment)) {
										return { kind: "confirm" };
									}
									authorisedBy = confirmation;
								} else if (policyCtx.confirmationMatches !== undefined) {
									authorisedBy = confirmation;
								} else {
									return { kind: "confirm" };
								}
							} else {
								const totals = new Map<string, number>();
								for (const record of policyCtx.settings.preauths) {
									if (
										record.kind !== "spend" ||
										record.total === undefined ||
										amount === undefined ||
										record.total.currency !== amount.currency
									) {
										continue;
									}
									const usage = readGrantUsageSync(record, nowMs, excludeEffectKey);
									if (usage !== undefined) totals.set(record.id, usage.usedMinor);
								}
								const matched = matchingSpend(
									policyCtx.settings.preauths,
									scope,
									payment.merchant,
									amount !== undefined ? { ...amount, known: true } : undefined,
									(record) => totals.get(record.id) ?? Number.NaN,
								);
								authorisedBy = matched?.id;
								// @guard:spend-authorisation
								if (authorisedBy === undefined) return { kind: "confirm" };
							}

							// invariant(L2-B4): evaluate money caps and record crossings only after payment authorisation is established
							const crossings: { readonly cap: MoneyCap; readonly windowKey: string }[] = [];
							for (const cap of policyCtx.settings.caps) {
								if (cap.unit !== "money") continue;
								if (amount !== undefined && cap.currency !== amount.currency) continue;
								if (!appliesToPayment(cap, payment)) continue;
								const startIso = new Date(
									budgetWindow(cap.window, nowMs, policyCtx.runStartedAt),
								).toISOString();
								const endIso = budgetWindowEnd(cap.window, nowMs);
								const perRun = cap.window === "run";
								const runKey = perRun
									? budgetRunKey(payment.thread, payment.runId ?? startIso)
									: startIso;

								if (amount === undefined) {
									if (cap.action === "pause") {
										recordCrossingSync(cap, runKey, nowMs);
										return { kind: "budget", cap };
									}
									continue;
								}
								const period = {
									from: startIso,
									...(endIso !== undefined ? { until: endIso } : {}),
									...(perRun
										? {
												run: {
													thread: payment.thread,
													...(payment.runId !== undefined ? { id: payment.runId } : {}),
												},
											}
										: {}),
								};
								const usage = readMoneyCapUsageSync(cap, period, payment.chief, excludeEffectKey);
								if (usage === undefined) {
									throw new SpendError({
										code: "invalid_budget",
										message: "Missing money budget scope.",
									});
								}
								const remote =
									cap.scope.kind === "project"
										? policyCtx.otherHostMoney?.(cap, period)
										: undefined;
								let total = safeAddMinor(usage.minor, amount.minor);
								if (remote !== undefined) {
									if (!Number.isSafeInteger(remote) || remote < 0) {
										throw new SpendError({
											code: "invalid_amount",
											message: "Invalid reported project money total.",
										});
									}
									total = safeAddMinor(total, remote);
								}
								if (total < cap.limit) continue;
								if (cap.action === "pause" && total > cap.limit) {
									recordCrossingSync(cap, runKey, nowMs);
									return { kind: "budget", cap };
								}
								crossings.push({ cap, windowKey: runKey });
							}

							const notify: MoneyCap[] = [];
							for (const { cap, windowKey } of crossings) {
								if (recordCrossingSync(cap, windowKey, nowMs) && cap.action === "notify") {
									notify.push(cap);
								}
							}

							if (existing.kind === "uncommitted") {
								// invariant(R1-L3-D1): reusing an uncommitted started reservation requires passing live grant/confirmation and money cap checks first, then attaches an independent holder token
								const holderToken = hexEncode(randomBytes(16));
								updateSpendAuthorisedByStmt.run(authorisedBy, payment.effectKey);
								insertHolderStmt.run(payment.effectKey, holderToken);
								return {
									kind: "covered",
									authorisedBy,
									state: "started",
									notify,
									created: false,
									reservationToken: holderToken,
								};
							}

							const reservationToken = hexEncode(randomBytes(16));
							deleteHoldersStmt.run(payment.effectKey);
							db.query("DELETE FROM policy_spends WHERE effect_key = ? AND state = 'failed'").run(
								payment.effectKey,
							);
							insertSpendStmt.run(
								payment.effectKey,
								payment.thread,
								payment.agent,
								payment.project ?? null,
								payment.merchant ?? null,
								payment.what ?? null,
								amount?.minor ?? null,
								amount?.currency ?? null,
								payment.instrument ?? null,
								authorisedBy,
								new Date(nowMs).toISOString(),
								payment.staff ?? null,
								payment.chief ?? null,
								payment.runId ?? null,
								payment.seat ?? null,
								payment.roleInstance ?? null,
								payment.workItem ?? null,
								reservationToken,
							);
							insertHolderStmt.run(payment.effectKey, reservationToken);
							return {
								kind: "covered",
								authorisedBy,
								state: "started",
								notify,
								created: true,
								reservationToken,
							};
						});
						return tx.immediate();
					},
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const settle: PolicySpendService["settle"] = (effectKey, state, receiptDigest) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const atIso = new Date(nowMs).toISOString();
				yield* Effect.try({
					try: () => {
						db.transaction(() => {
							settleSync(effectKey, state, receiptDigest, atIso, nowMs);
						}).immediate();
					},
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const readSpend: PolicySpendService["readSpend"] = (effectKey) =>
			Effect.try({
				try: () => {
					const row = selectSpendStmt.get(effectKey);
					return row ? Option.some(rowToSpendRecord(row)) : Option.none();
				},
				catch: (error) =>
					new SpendError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const readGrantUsage: PolicySpendService["readGrantUsage"] = (grant, nowOverride) =>
			Effect.gen(function* () {
				const nowMs = nowOverride ?? (yield* Clock.currentTimeMillis);
				return yield* Effect.try({
					try: () => Option.fromNullishOr(readGrantUsageSync(grant, nowMs)),
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const readBudgetState: PolicySpendService["readBudgetState"] = (caps, rev, scope) =>
			Effect.try({
				try: () => {
					const active = new Map<string, string>();
					for (const cap of caps) {
						if (budgetApplies(cap, scope)) {
							active.set(cap.id, canonicalJson(cap));
						}
					}
					const events: BudgetEvent[] = [];
					if (active.size > 0) {
						const rows = db
							.query<{ definition: string; window_key: string; at_ms: number }, [string]>(
								"SELECT definition, window_key, at_ms FROM policy_budget_events WHERE cleared_ms IS NULL AND cap_id IN (SELECT value FROM json_each(?)) ORDER BY at_ms, cap_id",
							)
							.all(JSON.stringify([...active.keys()]));
						for (const row of rows) {
							const cap = JSON.parse(row.definition) as Cap;
							// @guard:budget-enforcement
							if (active.get(cap.id) === row.definition) {
								events.push({ cap, window: row.window_key, at: row.at_ms });
							}
						}
					}
					const pauseEvents = events.filter((event) => event.cap.action === "pause");
					const paused = pauseEvents.map((event) => event.cap.id);
					return {
						status: paused.length > 0 ? "suspended" : "running",
						reason: paused.length > 0 ? "budget" : null,
						withholdWakes: paused.length > 0,
						rev,
						paused,
						events,
						cost: BUDGET_COST_DESCRIPTION,
						resume: pauseEvents.map((event) => ({
							method: "caps.set" as const,
							cap: event.cap,
							rev,
						})),
					} satisfies BudgetStateSummary;
				},
				catch: (error) =>
					new SpendError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const recordCapCrossing: PolicySpendService["recordCapCrossing"] = (cap, window, currentCaps) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () =>
						db
							.transaction((): "first" | "existing" | "stale" => {
								const current = currentCaps.find((candidate) => candidate.id === cap.id);
								if (current === undefined || canonicalJson(current) !== canonicalJson(cap)) {
									return "stale";
								}
								return recordCrossingSync(cap, window, nowMs) ? "first" : "existing";
							})
							.immediate(),
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const governorCrossing: PolicySpendService["governorCrossing"] = (cap, window, currentCaps) =>
			Effect.gen(function* () {
				if (cap.unit === "money") {
					return yield* new SpendError({
						code: "invalid_budget",
						message: "Money budgets are reserved in the spend ledger.",
					});
				}
				return yield* recordCapCrossing(cap, window, currentCaps);
			});

		const clearBudgetCrossings: PolicySpendService["clearBudgetCrossings"] = (capId) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* Effect.try({
					try: () => {
						clearCrossingStmt.run(nowMs, capId);
					},
					catch: (error) =>
						new SpendError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			});

		const observeBudget: PolicySpendService["observeBudget"] = (observation) =>
			Effect.try({
				try: () => {
					const { scope, runId, at, sourceId } = observation;
					if (!sourceId || !scope.thread || !runId || !Number.isSafeInteger(at) || at < 0) {
						throw new SpendError({
							code: "invalid_budget",
							message: "Invalid budget observation.",
						});
					}
					const body = canonicalJson(observation);
					const kind =
						observation.kind === "progress" && !countsAsProgress(observation.evidence)
							? "unchanged"
							: observation.kind;
					db.transaction(() => {
						const prior = db
							.query<{ body: string }, [string]>(
								"SELECT body FROM policy_budget_observations WHERE source_id = ?",
							)
							.get(sourceId);
						if (prior) {
							if (prior.body === body) return;
							throw new SpendError({
								code: "terms_mismatch",
								message: "Budget observation identity conflict.",
							});
						}
						db.query(
							"INSERT INTO policy_budget_observations (source_id, thread, project, staff, chief, run_id, at_ms, kind, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
						).run(
							sourceId,
							scope.thread,
							scope.project ?? null,
							scope.staff ?? null,
							scope.chief ?? null,
							runId,
							at,
							kind,
							body,
						);
					}).immediate();
				},
				catch: (error) =>
					error instanceof SpendError
						? error
						: new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const readCounterCap: PolicySpendService["readCounterCap"] = (cap, active) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () => {
						if (
							(cap.unit !== "wakes" && cap.unit !== "runs_without_progress") ||
							(active !== undefined && !budgetApplies(cap, active.scope))
						) {
							return Option.none<number>();
						}
						const field = cap.scope.kind;
						const subject =
							cap.scope.ref ?? (field !== "account" ? active?.scope[field] : undefined);
						if (field !== "account" && subject === undefined) return Option.none<number>();
						const colClause = field === "account" ? "" : ` AND ${field} = ?`;
						const binds: (string | number)[] = [];
						if (cap.unit === "wakes") {
							if (cap.window === "run" && active === undefined) return Option.none<number>();
							const startMs = budgetWindow(cap.window, nowMs, active?.runStartedAt);
							binds.push(startMs, nowMs);
							if (field !== "account" && subject !== undefined) binds.push(subject);
							const runClause = cap.window === "run" ? " AND thread = ? AND run_id = ?" : "";
							if (cap.window === "run" && active !== undefined) {
								binds.push(active.scope.thread, active.runId);
							}
							const row = db
								.query<{ n: number }, (string | number)[]>(
									`SELECT COUNT(*) AS n FROM policy_budget_observations WHERE kind = 'wake' AND at_ms BETWEEN ? AND ?${colClause}${runClause}`,
								)
								.get(...binds);
							return Option.some(row?.n ?? 0);
						}
						const latestBinds: (string | number)[] = [nowMs];
						if (field !== "account" && subject !== undefined) latestBinds.push(subject);
						const latest = db
							.query<{ at_ms: number; seq: number }, (string | number)[]>(
								`SELECT at_ms, seq FROM policy_budget_observations WHERE kind = 'progress' AND at_ms <= ?${colClause} ORDER BY at_ms DESC, seq DESC LIMIT 1`,
							)
							.get(...latestBinds);
						const countBinds: (string | number)[] = [nowMs, latest?.at_ms ?? -1, latest?.seq ?? -1];
						if (field !== "account" && subject !== undefined) countBinds.push(subject);
						const row = db
							.query<{ n: number }, (string | number)[]>(
								`SELECT COUNT(*) AS n FROM (SELECT r.thread, r.run_id FROM policy_budget_observations r WHERE kind = 'run_ended' AND at_ms <= ? AND (at_ms, seq) > (?, ?)${colClause} AND NOT EXISTS (SELECT 1 FROM policy_budget_observations p WHERE p.kind = 'progress' AND p.thread = r.thread AND p.run_id = r.run_id AND p.at_ms <= r.at_ms) GROUP BY r.thread, r.run_id)`,
							)
							.get(...countBinds);
						return Option.some(row?.n ?? 0);
					},
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const counterDecision: PolicySpendService["counterDecision"] = ({
			input,
			currentCaps,
			usage,
			increment = 0,
		}) =>
			Effect.gen(function* () {
				const { cap } = input;
				if (
					(cap.unit !== "wakes" && cap.unit !== "runs_without_progress") ||
					!budgetApplies(cap, input.scope)
				) {
					return Option.none<CounterDecisionResult>();
				}
				let consumed: number;
				let inc: number;
				if (usage !== undefined) {
					const measured = yield* usage(cap);
					consumed = measured.consumed;
					inc = measured.increment;
				} else {
					const counted = yield* readCounterCap(cap, {
						scope: input.scope,
						runId: input.runId,
						...(input.runStartedAt !== undefined ? { runStartedAt: input.runStartedAt } : {}),
					});
					consumed = Option.isSome(counted) ? counted.value : 0;
					inc = increment;
				}
				if (
					!Number.isSafeInteger(consumed) ||
					consumed < 0 ||
					!Number.isSafeInteger(inc) ||
					inc < 0
				) {
					return yield* new SpendError({
						code: "invalid_budget",
						message: "Invalid budget counter.",
					});
				}
				if (consumed + inc <= cap.limit && (inc !== 0 || consumed < cap.limit)) {
					return Option.none<CounterDecisionResult>();
				}
				const window = yield* Effect.try({
					try: () =>
						cap.unit === "runs_without_progress"
							? "consecutive"
							: cap.window === "run"
								? budgetRunKey(input.scope.thread, input.runId)
								: String(budgetWindow(cap.window, input.now, input.runStartedAt)),
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "invalid_window",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const recorded = yield* recordCapCrossing(cap, window, currentCaps);
				if (recorded === "stale") return Option.none<CounterDecisionResult>();
				return Option.some<CounterDecisionResult>({
					cap,
					window,
					action: cap.action,
					first: recorded === "first",
				});
			});

		const makeBudgetHolds: PolicySpendService["makeBudgetHolds"] = (readCapsAndRev, ports) =>
			Effect.gen(function* () {
				const sem = yield* Semaphore.make(1);
				return {
					beforeWake: (subject) =>
						Effect.gen(function* () {
							const { caps, rev } = yield* readCapsAndRev();
							const state = yield* readBudgetState(caps, rev, subject);
							return state.withholdWakes ? Option.some("budget" as const) : Option.none<"budget">();
						}),
					reconcile: (scope) =>
						sem.withPermit(
							Effect.gen(function* () {
								const { caps, rev } = yield* readCapsAndRev();
								const subjects = yield* ports.subjects(scope);
								for (const subject of subjects) {
									const state = yield* readBudgetState(caps, rev, subject);
									const key = derivedKey(
										"budget-suspension",
										subject.thread,
										String(state.rev),
										...state.paused,
									);
									yield* ports.suspension(subject.thread, state.withholdWakes, key);
									for (const event of state.events) {
										const id = derivedKey(
											"budget-crossed",
											event.cap.id,
											event.window,
											String(event.at),
											String(event.cap.limit),
											event.cap.action,
										);
										yield* ports.notice(event, id);
									}
								}
							}),
						),
				} satisfies BudgetHoldsController;
			});

		const applySettlement: PolicySpendService["applySettlement"] = (
			message,
			requirePayment = false,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () => {
						const { effectKey, thread, conversation, task, settlement } = structuredClone(message);
						if (!effectKey || !thread) {
							throw new SpendError({
								code: "invalid_settlement",
								message: "Missing effect identity.",
							});
						}
						if (
							settlement === null ||
							typeof settlement !== "object" ||
							Array.isArray(settlement)
						) {
							throw new SpendError({
								code: "invalid_settlement",
								message: "Invalid effect settlement.",
							});
						}
						try {
							Schema.decodeUnknownSync(SettlementKindSchema)(settlement.kind);
						} catch {
							throw new SpendError({
								code: "invalid_settlement",
								message: `Invalid settlement kind: ${String((settlement as { kind?: unknown }).kind)}`,
							});
						}
						if (settlement.kind === "done" && settlement.receipt === undefined) {
							throw new SpendError({
								code: "invalid_settlement",
								message: "Done settlement requires a receipt.",
							});
						}
						if (
							(settlement.kind === "failed" || settlement.kind === "abandoned") &&
							typeof settlement.reason !== "string"
						) {
							throw new SpendError({
								code: "invalid_settlement",
								message: "Failed or abandoned settlement requires a reason string.",
							});
						}

						const identity = canonicalJson({ thread, conversation, task });
						const digest = sha256Hex(canonicalBytes(settlement));
						const receiptDigest =
							settlement.kind === "done"
								? sha256Hex(canonicalBytes(settlement.receipt))
								: undefined;
						return db
							.transaction((): SettlementReceipt => {
								const payment = selectSpendStmt.get(effectKey);
								if (requirePayment && (!payment || payment.thread !== thread))
									throw new SpendError({
										code: "settlement_conflict",
										message: "Matching payment reservation required.",
									});
								const existing = db
									.query<{ identity: string; digest: string; body: string }, [string]>(
										"SELECT identity, digest, body FROM policy_effect_settlements WHERE effect_key = ?",
									)
									.get(effectKey);
								if (existing) {
									if (existing.identity !== identity) {
										throw new SpendError({
											code: "settlement_conflict",
											message: "Effect belongs to a different invocation.",
										});
									}
									const accepted = JSON.parse(existing.body) as SettlementReceipt;
									if (existing.digest === digest || settlement.kind === "unknown") {
										if (requirePayment && accepted.state === "done")
											settleSync(effectKey, "settled", accepted.receiptDigest, accepted.at, nowMs);
										return accepted;
									}
									if (accepted.state !== "unknown") {
										throw new SpendError({
											code: "settlement_conflict",
											message: "Effect already has a different settlement.",
										});
									}
								}
								const atIso = new Date(nowMs).toISOString();
								const receipt: SettlementReceipt = {
									effectKey,
									thread,
									conversation,
									task,
									state: settlement.kind,
									...(receiptDigest !== undefined ? { receiptDigest } : {}),
									at: atIso,
								};
								if (payment) {
									if (payment.thread !== thread) {
										throw new SpendError({
											code: "settlement_conflict",
											message: "Payment belongs to a different thread.",
										});
									}
									settleSync(
										effectKey,
										settlement.kind === "done"
											? "settled"
											: settlement.kind === "abandoned"
												? "failed"
												: settlement.kind,
										receiptDigest,
										atIso,
										nowMs,
									);
								}
								const body = canonicalJson(receipt);
								db.query(
									"INSERT INTO policy_effect_settlements (effect_key, thread, identity, body, digest) VALUES (?, ?, ?, ?, ?) ON CONFLICT(effect_key) DO UPDATE SET body = excluded.body, digest = excluded.digest",
								).run(effectKey, thread, identity, body, digest);
								db.query(
									"INSERT INTO policy_effect_settlement_delivery (effect_key, state, body, delivered) VALUES (?, ?, ?, 0)",
								).run(effectKey, settlement.kind, body);
								return receipt;
							})
							.immediate();
					},
					catch: (error) =>
						error instanceof SpendError
							? error
							: new SpendError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const readSettlement: PolicySpendService["readSettlement"] = (thread, effectKey) =>
			Effect.try({
				try: () => {
					const row = db
						.query<{ body: string }, [string, string]>(
							"SELECT body FROM policy_effect_settlements WHERE thread = ? AND effect_key = ?",
						)
						.get(thread, effectKey);
					return row ? Option.some(JSON.parse(row.body) as SettlementReceipt) : Option.none();
				},
				catch: (error) =>
					new SpendError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const listPendingSettlementDeliveries: PolicySpendService["listPendingSettlementDeliveries"] =
			() =>
				Effect.try({
					try: () =>
						db
							.query<{ seq: number; effect_key: string; state: string; body: string }, []>(
								"SELECT seq, effect_key, state, body FROM policy_effect_settlement_delivery WHERE delivered = 0 ORDER BY seq ASC",
							)
							.all()
							.map((row) => ({
								seq: row.seq,
								effectKey: row.effect_key,
								state: row.state,
								receipt: JSON.parse(row.body) as SettlementReceipt,
							})),
					catch: (error) =>
						new SpendError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});

		const drainSettlementDeliveries: PolicySpendService["drainSettlementDeliveries"] = (send) =>
			Effect.gen(function* () {
				let count = 0;
				for (;;) {
					const next = yield* Effect.try({
						try: () =>
							db
								.query<{ seq: number; effect_key: string; state: string; body: string }, []>(
									"SELECT seq, effect_key, state, body FROM policy_effect_settlement_delivery WHERE delivered = 0 ORDER BY seq ASC LIMIT 1",
								)
								.get() ?? undefined,
						catch: (error) =>
							new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
					});
					if (next === undefined) return count;
					const receipt = JSON.parse(next.body) as SettlementReceipt;
					yield* send(receipt, `settlement:${next.effect_key}:${next.state}`);
					yield* Effect.try({
						try: () => {
							db.query(
								"UPDATE policy_effect_settlement_delivery SET delivered = 1 WHERE seq = ?",
							).run(next.seq);
						},
						catch: (error) =>
							new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
					});
					count++;
				}
			});

		const queryLedger: PolicySpendService["queryLedger"] = (input) =>
			Effect.try({
				try: () => {
					const fromMs = Date.parse(input.from);
					const toMs = Date.parse(input.to);
					if (
						!Number.isSafeInteger(fromMs) ||
						fromMs < 0 ||
						!Number.isSafeInteger(toMs) ||
						toMs <= fromMs
					) {
						throw new SpendError({ code: "invalid_window", message: "Invalid ledger time range." });
					}
					const fromIso = new Date(fromMs).toISOString();
					const toIso = new Date(toMs).toISOString();
					const condition =
						input.scope.kind === "account" ? "" : ` AND ${scopeColumns[input.scope.kind]} = ?`;
					const binds =
						input.scope.kind === "account"
							? [fromIso, toIso]
							: [fromIso, toIso, input.scope.ref ?? ""];
					const groupExpr = groupColumns[input.groupBy];
					const rawChargeRows = db
						.query<{ key: string; currency: string | null; amount: number | null }, string[]>(
							`SELECT COALESCE(${groupExpr}, '(unattributed)') AS key, currency, amount FROM policy_spends WHERE state IN ('settled', 'unknown') AND started_at >= ? AND started_at < ?${condition} ORDER BY 1, 2`,
						)
						.all(...binds);
					const grouped = new Map<
						string,
						{
							readonly key: string;
							readonly currency: string | null;
							minor: number;
							unpriced: number;
						}
					>();
					for (const row of rawChargeRows) {
						const bucketKey = canonicalJson([row.key, row.currency]);
						let bucket = grouped.get(bucketKey);
						if (bucket === undefined) {
							bucket = { key: row.key, currency: row.currency, minor: 0, unpriced: 0 };
							grouped.set(bucketKey, bucket);
						}
						if (row.amount === null || row.currency === null) {
							bucket.unpriced++;
						} else {
							bucket.minor = safeAddMinor(bucket.minor, row.amount);
						}
					}
					const limit = Math.max(1, Math.min(500, input.limit ?? 100));
					const after = input.after;
					const paymentRows = db
						.query<SpendRow, (string | number)[]>(
							`SELECT * FROM policy_spends WHERE started_at >= ? AND started_at < ?${condition}${after ? " AND (started_at > ? OR (started_at = ? AND effect_key > ?))" : ""} ORDER BY started_at, effect_key LIMIT ?`,
						)
						.all(
							...binds,
							...(after ? [after.startedAt, after.startedAt, after.effectKey] : []),
							limit + 1,
						);
					const page = paymentRows.slice(0, limit);
					const last = page.at(-1);
					return {
						charges: [...grouped.values()],
						payments: page.map(rowToSpendRecord),
						...(paymentRows.length > limit && last
							? { next: { startedAt: last.started_at, effectKey: last.effect_key } }
							: {}),
					};
				},
				catch: (error) =>
					error instanceof SpendError
						? error
						: new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const projectMoney: PolicySpendService["projectMoney"] = (project, period) =>
			Effect.try({
				try: () => {
					if (
						!project ||
						!Number.isSafeInteger(period.from) ||
						!Number.isSafeInteger(period.to) ||
						period.to <= period.from
					) {
						throw new SpendError({
							code: "invalid_window",
							message: "Invalid project money period.",
						});
					}
					const binds: string[] = [
						project,
						new Date(period.from).toISOString(),
						new Date(period.to).toISOString(),
					];
					let extra = "";
					if (period.thread !== undefined) {
						extra += " AND thread = ?";
						binds.push(period.thread);
					}
					if (period.runId !== undefined) {
						extra += " AND run_id = ?";
						binds.push(period.runId);
					}
					const rows = db
						.query<{ currency: string; amount: number }, string[]>(
							`SELECT currency, amount FROM policy_spends WHERE project = ? AND state <> 'failed' AND amount IS NOT NULL AND currency IS NOT NULL AND started_at >= ? AND started_at < ?${extra} ORDER BY currency`,
						)
						.all(...binds);
					const byCurrency = new Map<string, number>();
					for (const row of rows) {
						const prev = byCurrency.get(row.currency) ?? 0;
						byCurrency.set(row.currency, safeAddMinor(prev, row.amount));
					}
					return [...byCurrency.entries()].map(([currency, minor]) => ({ currency, minor }));
				},
				catch: (error) =>
					error instanceof SpendError
						? error
						: new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const listAuditOutbox: PolicySpendService["listAuditOutbox"] = () =>
			Effect.try({
				try: () =>
					db
						.query<{ key: string; effect_key: string; payload: string; created_ms: number }, []>(
							"SELECT key, effect_key, payload, created_ms FROM policy_spend_audit_outbox ORDER BY created_ms ASC, key ASC",
						)
						.all()
						.map((row) => ({
							key: row.key,
							effectKey: row.effect_key,
							payload: JSON.parse(row.payload) as Record<string, unknown>,
							createdMs: row.created_ms,
						})),
				catch: (error) =>
					new SpendError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const drainAuditOutbox: PolicySpendService["drainAuditOutbox"] = (publish) =>
			Effect.gen(function* () {
				const entries = yield* listAuditOutbox();
				if (entries.length === 0) return 0;
				yield* publish(entries);
				yield* Effect.try({
					try: () => {
						db.query(
							"DELETE FROM policy_spend_audit_outbox WHERE key IN (SELECT value FROM json_each(?))",
						).run(JSON.stringify(entries.map((entry) => entry.key)));
					},
					catch: (error) =>
						new SpendError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				return entries.length;
			});

		const budgetDoctor: PolicySpendService["budgetDoctor"] = (caps, options) =>
			Effect.gen(function* () {
				const code = "caps.near_limit";
				if (caps.length === 0) {
					return {
						code,
						status: "ok",
						detail: "The owner has configured no budget caps on this host.",
					} satisfies BudgetDoctorRow;
				}
				const nowMs = yield* Clock.currentTimeMillis;
				let missing = 0;
				let near = 0;
				let closest:
					| {
							readonly cap: Cap;
							readonly used: number;
							readonly fraction: number;
							readonly exact: boolean;
					  }
					| undefined;

				for (const cap of caps) {
					let used: number | undefined;
					let exact = true;
					if (cap.unit === "money" && cap.window !== "run") {
						const local = yield* Effect.try({
							try: () => {
								const until = budgetWindowEnd(cap.window, nowMs);
								return readMoneyCapUsageSync(cap, {
									from: new Date(budgetWindow(cap.window, nowMs)).toISOString(),
									...(until !== undefined ? { until } : {}),
								});
							},
							catch: (error) =>
								error instanceof SpendError
									? error
									: new SpendError({
											code: "invalid_amount",
											message: error instanceof Error ? error.message : String(error),
										}),
						});
						if (local !== undefined) {
							used = local.minor;
							exact = local.unpriced === 0;
							if (cap.scope.kind === "project") {
								if (options?.otherHostMoney !== undefined) {
									const remoteOpt = yield* options.otherHostMoney(cap);
									if (Option.isSome(remoteOpt)) {
										const remote = remoteOpt.value;
										used = yield* Effect.try({
											try: () => safeAddMinor(used ?? 0, remote),
											catch: (error) =>
												error instanceof SpendError
													? error
													: new SpendError({
															code: "invalid_amount",
															message: error instanceof Error ? error.message : String(error),
														}),
										});
									} else {
										exact = false;
									}
								} else {
									exact = false;
								}
							}
						}
					} else if (cap.unit === "wakes" || cap.unit === "runs_without_progress") {
						const counted = yield* readCounterCap(cap);
						if (Option.isSome(counted)) used = counted.value;
					} else if (options?.consumed !== undefined) {
						const custom = yield* options.consumed(cap);
						if (Option.isSome(custom)) used = custom.value;
					}

					if (
						used === undefined ||
						!Number.isFinite(used) ||
						used < 0 ||
						(cap.unit !== "credits" && !Number.isSafeInteger(used))
					) {
						missing++;
						continue;
					}
					if (!exact) missing++;
					const fraction = cap.limit === 0 ? Number.POSITIVE_INFINITY : used / cap.limit;
					if (fraction >= 0.9) near++;
					if (closest === undefined || fraction > closest.fraction) {
						closest = { cap, used, fraction, exact };
					}
				}
				const measured =
					closest !== undefined
						? ` Closest is ${closest.cap.id} with ${closest.exact ? "" : "at least "}${closest.used} of ${closest.cap.limit} ${closest.cap.unit === "money" ? `${closest.cap.currency} minor units` : closest.cap.unit} (${closest.cap.window}).`
						: "";
				const absent =
					missing > 0
						? ` Exact consumption was unavailable for ${missing} of ${caps.length} caps.`
						: "";
				return {
					code,
					status: near > 0 ? "warn" : missing > 0 ? "unknown" : "ok",
					detail: `${near} measured caps reached at least 90% of their limit.${measured}${absent}`,
				} satisfies BudgetDoctorRow;
			});

		const release: PolicySpendService["release"] = (effectKey, options) =>
			Effect.try({
				try: () =>
					db.transaction(() => releaseSpendReservationInTxSync(db, effectKey, options)).immediate(),
				catch: (error) =>
					error instanceof SpendError
						? error
						: new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const commitForRun: PolicySpendService["commitForRun"] = (effectKey) =>
			Effect.try({
				try: () => db.transaction(() => commitSpendForRunInTxSync(db, effectKey)).immediate(),
				catch: (error) =>
					error instanceof SpendError
						? error
						: new SpendError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		return {
			authorise,
			settle,
			release,
			commitForRun,
			readSpend,
			readGrantUsage,
			readGrantUsageSync,
			readBudgetState,
			recordCapCrossing,
			governorCrossing,
			counterDecision,
			makeBudgetHolds,
			clearBudgetCrossings,
			observeBudget,
			readCounterCap,
			applySettlement,
			readSettlement,
			listPendingSettlementDeliveries,
			drainSettlementDeliveries,
			queryLedger,
			projectMoney,
			listAuditOutbox,
			drainAuditOutbox,
			budgetDoctor,
		};
	});
}
