export * from "./bp-skills.ts";

import * as Schema from "effect/Schema";
import {
	BpSkillsDraftParams,
	BpSkillsDraftResult,
	BpSkillsEnsureParams,
	BpSkillsEnsureResult,
	BpSkillsFindParams,
	BpSkillsFindResult,
	BpSkillsInstallParams,
	BpSkillsInstallResult,
	BpSkillsReadParams,
	BpSkillsReadResult,
	BpSkillsSubmitParams,
	BpSkillsSubmitResult,
	BpSkillsUnpinParams,
	BpSkillsUnpinResult,
	SkillScope,
} from "./bp-skills.ts";
import {
	AnyObject,
	CurrencyCode,
	Hex64,
	NonEmptyText,
	NonNegInt,
	NonNegNum,
	PosInt,
	ValidUrl,
} from "./fields.ts";
import {
	InteractionIdString,
	RunnerInstanceIdString,
	SecretHandleIdString,
	ThreadIdString,
	UuidV7,
} from "./ids.ts";
import {
	McpCatalogueFields,
	McpNativeSearchCards,
	McpStoredAuth,
	McpStoredTransport,
	McpWebSearch,
} from "./mcp.ts";
import { args, stored } from "./schema.ts";
import { CommerceToolKinds, OptionalCardHint, ThreadParams, ToolContent } from "./shapes.ts";

export const BP_PROTOCOL_VERSION = "1.0" as const;
export const BP_BUILTIN_SOURCE_ID = "hudson/registry" as const;
export const BP_INLINE_BODY_THRESHOLD_BYTES = 256 * 1024;

const PurchaseEnvelopeId = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^pe_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u)),
);
const JsonValue = Schema.Json;
const JsonObject = Schema.Record(Schema.String, JsonValue);

export const BpErrorClass = Schema.Literals([
	"invalid_arguments",
	"not_found",
	"conflict",
	"denied",
	"sandbox",
	"timeout",
	"unavailable",
	"interrupted",
	"limit",
	"internal",
]);
export type BpErrorClass = typeof BpErrorClass.Type;

const BpCatalogueHostRequirement = Schema.Literals(["macos_gui", "local_browser"]);

const BpCardKind = Schema.Literals([
	"tool",
	"namespace",
	"skill",
	"role",
	"agent",
	"project",
	"service",
]);

const BpAvailability = Schema.Literals([
	"available",
	"connecting",
	"auth_required",
	"not_connected",
	"not_installed",
	"unavailable",
	"switched_off",
]);

export const BpViewSpec = stored({
	builtinBindings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	kind: Schema.String,
	access: Schema.String,
	rolePolicy: Schema.optionalKey(
		stored({
			inherit: Schema.Array(Schema.String),
			resident: Schema.Array(Schema.String),
			deny: Schema.Array(Schema.String),
		}),
	),
	ownerOff: Schema.Array(Schema.String),
	project: Schema.optionalKey(Schema.String),
	helperOf: Schema.optionalKey(Schema.String),
	allowedDomains: Schema.optionalKey(Schema.Array(Schema.String)),
	deniedDomains: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type BpViewSpec = typeof BpViewSpec.Type;

const BpVendorOperations = stored({
	provider: Schema.Literals(["stripe", "shopify", "generic"]),
	merchant: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
	canMoveMoney: Schema.optionalKey(Schema.Boolean),
	tools: CommerceToolKinds,
});

const BpWebhookManagement = stored({
	provider: Schema.Literals(["stripe", "linear", "github", "unknown"]),
	tool: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
});

export const BpCapabilityCard = stored({
	id: NonEmptyText,
	kind: BpCardKind,
	...McpCatalogueFields,
	definition: Schema.optionalKey(JsonObject),
	definitionDigest: Schema.optionalKey(Schema.String),
	source: stored({
		kind: Schema.Literals(["builtin", "mcp", "skill", "role_library", "project", "catalog"]),
		id: Schema.String,
		revision: Schema.String,
	}),
	origin: Schema.Literals(["hudson", "owner", "agent", "catalog", "workspace"]),
	effect: stored({
		template: Schema.optionalKey(AnyObject),
		vendor: Schema.optionalKey(BpVendorOperations),
	}),
	replay: Schema.Literals(["read", "idempotent", "keyed", "reattachable", "unrepeatable"]),
	availability: BpAvailability,
	connect: Schema.optionalKey(
		stored({
			action: Schema.Literals(["mcp_oauth", "add_server", "install_skill", "manual_secret"]),
			ref: Schema.String,
		}),
	),
	hosts: Schema.optionalKey(
		stored({ requires: Schema.optionalKey(Schema.Array(BpCatalogueHostRequirement)) }),
	),
	exposure: Schema.Literals(["core", "resident", "deferred", "hidden"]),
	sortKey: Schema.String,
});
export type BpCapabilityCard = typeof BpCapabilityCard.Type;

export const BpMcpServerEntry = stored({
	webhookManagement: Schema.optionalKey(BpWebhookManagement),
	vendor: Schema.optionalKey(BpVendorOperations),
	name: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
	),
	webSearch: Schema.optionalKey(McpWebSearch),
	transport: McpStoredTransport,
	auth: Schema.optionalKey(McpStoredAuth),
	hosts: Schema.optionalKey(
		Schema.Union([Schema.Literals(["any", "local-only"]), Schema.Array(Schema.String)]),
	),
	share: Schema.optionalKey(Schema.Literals(["host", "thread"])),
	enabled: Schema.optionalKey(Schema.Boolean),
	credentialNotes: Schema.optionalKey(Schema.Array(Schema.String)),
	required: Schema.optionalKey(Schema.Boolean),
	sandbox: Schema.optionalKey(Schema.String),
	sampling: Schema.optionalKey(stored({ allowed: Schema.Boolean })),
	trust: Schema.optionalKey(Schema.Literals(["user-declared", "verified-publisher", "untrusted"])),
	startup: Schema.optionalKey(Schema.Literals(["connection", "catalog"])),
	timeouts: Schema.optionalKey(
		stored({
			startupMs: Schema.optionalKey(PosInt),
			callMs: Schema.optionalKey(PosInt),
			maxCallMs: Schema.optionalKey(
				PosInt.pipe(Schema.check(Schema.isLessThanOrEqualTo(3_600_000))),
			),
		}),
	),
	tools: Schema.optionalKey(
		stored({
			allow: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
			deny: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
			approval: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		}),
	),
	elicitation: Schema.optionalKey(Schema.Boolean),
	roots: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
	exposure: Schema.optionalKey(Schema.Literals(["deferred", "always", "hidden"])),
});
export type BpMcpServerEntry = typeof BpMcpServerEntry.Type;

const BpComputerSetupLink = stored({
	action: Schema.Literal("open_guide"),
	title: Schema.String,
	url: ValidUrl,
});

const BpComputerUnavailable = stored({
	connect: Schema.optionalKey(BpComputerSetupLink),
	state: Schema.Literals(["not_installed", "launch_failed", "host_offline", "needs_grant"]),
	host: Schema.String,
	reason: Schema.String,
});

const BpCallRef = args({ threadId: ThreadIdString, callId: Schema.String });

export const BpContent = Schema.Union([
	ToolContent,
	stored({
		type: Schema.Literal("inline_image"),
		mediaType: NonEmptyText,
		dataBase64: Schema.String,
	}),
]);
export type BpContent = typeof BpContent.Type;

const BpElicitation = Schema.Union([
	stored({
		mode: Schema.Literal("form"),
		message: Schema.String,
		fields: JsonValue,
		required: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
	stored({ mode: Schema.Literal("url"), message: Schema.String, url: Schema.String }),
]);

export const BpPageFact = Schema.Union([
	stored({
		kind: Schema.Literal("checkout"),
		merchant: Schema.optionalKey(Schema.String),
		total: Schema.optionalKey(stored({ minor: Schema.Finite, currency: Schema.String })),
		paymentFormPresent: Schema.optionalKey(Schema.Boolean),
		zeroCostCommitment: Schema.optionalKey(Schema.Boolean),
	}),
	stored({
		kind: Schema.Literal("compose"),
		channelKind: Schema.Literals(["messenger", "email"]),
		recipient: Schema.optionalKey(Schema.String),
	}),
]);
export type BpPageFact = typeof BpPageFact.Type;

export const BpCallOutcome = Schema.Union([
	stored({
		state: Schema.Literal("completed"),
		content: Schema.Array(BpContent),
		structured: Schema.optionalKey(JsonValue),
		details: Schema.optionalKey(JsonValue),
		isError: Schema.Boolean,
		untrusted: Schema.Boolean,
	}),
	stored({ state: Schema.Literal("failed"), errorClass: BpErrorClass, message: Schema.String }),
	stored({ state: Schema.Literal("unknown"), message: Schema.String }),
	stored({
		state: Schema.Literal("input_required"),
		round: NonNegInt,
		requestState: Schema.Union([Schema.String, stored({ blob: Schema.String })]),
		elicitation: BpElicitation,
	}),
	stored({
		state: Schema.Literal("task_pending"),
		taskId: Schema.String,
		pollMs: NonNegInt,
		ttlMs: NonNegInt,
		requestState: Schema.optionalKey(Schema.String),
	}),
	stored({ state: Schema.Literal("backgrounded") }),
	stored({ state: Schema.Literal("cancelled") }),
]);
export type BpCallOutcome = typeof BpCallOutcome.Type;

export const BpSearchRow = stored({
	cardId: Schema.String,
	kind: BpCardKind,
	name: Schema.String,
	namespace: Schema.optionalKey(Schema.String),
	summary: Schema.String,
	signature: Schema.optionalKey(Schema.String),
	availability: BpAvailability,
	score: Schema.Finite,
});

export const BpSecretProviderKind = Schema.Literals([
	"hudson_vault",
	"1password_desktop",
	"1password_service_account",
	"unknown",
]);
export type BpSecretProviderKind = typeof BpSecretProviderKind.Type;

const BpSecretCategory = Schema.Literals([
	"login",
	"credit_card",
	"identity",
	"api_credential",
	"password",
	"secure_note",
	"other",
	"unknown",
]);

const BpSecretResolveKind = Schema.Literals(["login", "totp", "card", "identity"]);

export const BpSecretMatchSummary = stored({
	handle: SecretHandleIdString,
	provider: BpSecretProviderKind,
	vaultId: Schema.String,
	vaultName: Schema.String,
	itemId: Schema.String,
	title: Schema.String,
	category: BpSecretCategory,
	origins: Schema.Array(Schema.String),
	usernameHint: Schema.optionalKey(Schema.String),
	cardHint: OptionalCardHint,
	hasTotp: Schema.Boolean,
	fieldLabels: Schema.Array(Schema.String),
	tags: Schema.Array(Schema.String),
});
export type BpSecretMatchSummary = typeof BpSecretMatchSummary.Type;

const OwnerSecretHandle = stored({ handle: SecretHandleIdString });
export const OwnerSecretHandleParams = args({ handle: SecretHandleIdString });

const paymentRails = [
	"ucp_stripe_link",
	"web_stripe_link_vcard",
	"owner_chrome_saved",
	"1password_card",
	"vault_card",
	"handoff",
] as const;
export const PaymentRail = Schema.Literals(paymentRails);
export type PaymentRail = typeof PaymentRail.Type;

const orderedPaymentRails = [
	"web_stripe_link_vcard",
	"owner_chrome_saved",
	"1password_card",
	"vault_card",
] as const satisfies readonly PaymentRail[];
const OrderedPaymentRail = Schema.Literals(orderedPaymentRails);
type OrderedPaymentRail = typeof OrderedPaymentRail.Type;

export function ownerRailOrder(stored: unknown): {
	readonly railOrder: OrderedPaymentRail[];
	readonly customOrder: boolean;
} {
	const valid = new Set<string>(orderedPaymentRails);
	const chosen: OrderedPaymentRail[] = [];
	if (Array.isArray(stored)) {
		for (const rail of stored) {
			if (
				typeof rail === "string" &&
				valid.has(rail) &&
				!chosen.includes(rail as OrderedPaymentRail)
			) {
				chosen.push(rail as OrderedPaymentRail);
			}
		}
	}
	return {
		railOrder: [...chosen, ...orderedPaymentRails.filter((rail) => !chosen.includes(rail))],
		customOrder: chosen.length > 0,
	};
}

export const PaymentEscalation = Schema.Literals([
	"three_d_secure",
	"apple_pay",
	"shop_pay",
	"captcha",
	"unrecognized_form",
	"no_instrument",
]);
export type PaymentEscalation = typeof PaymentEscalation.Type;

export const PurchaseEnvelope = stored({
	envelopeId: PurchaseEnvelopeId,
	digest: Hex64,
	merchant: stored({
		name: NonEmptyText,
		domain: NonEmptyText,
		profileUrl: Schema.optionalKey(NonEmptyText),
	}),
	items: Schema.Array(
		stored({ id: NonEmptyText, title: NonEmptyText, quantity: PosInt, unitMinor: NonNegInt }),
	).pipe(Schema.check(Schema.isMinLength(1))),
	totals: stored({
		subtotalMinor: NonNegInt,
		shippingMinor: NonNegInt,
		taxMinor: NonNegInt,
		feesMinor: NonNegInt,
		totalMinor: NonNegInt,
		currency: CurrencyCode,
	}),
	shipTo: Schema.optionalKey(stored({ label: NonEmptyText, addressSha256: Hex64 })),
	delivery: Schema.optionalKey(NonEmptyText),
	cancellation: Schema.optionalKey(NonEmptyText),
	checkoutId: Schema.optionalKey(NonEmptyText),
	page: Schema.optionalKey(
		stored({
			origin: NonEmptyText,
			screenshotSha256: Hex64,
			extractedBy: Schema.Literals(["code", "model_read"]),
			modelRead: Schema.optionalKey(Schema.Array(NonEmptyText)),
		}),
	),
	defaultsUsed: Schema.Array(NonEmptyText),
	merchantExpiresAt: Schema.optionalKey(NonNegInt),
});
export type PurchaseEnvelope = typeof PurchaseEnvelope.Type;

export const PurchaseReceipt = stored({
	envelopeId: PurchaseEnvelopeId,
	threadId: ThreadIdString,
	status: Schema.Literals([
		"completed",
		"quote_changed",
		"handed_off",
		"declined",
		"not_placed",
		"unknown",
	]),
	rail: Schema.optionalKey(PaymentRail),
	instrument: Schema.optionalKey(Schema.String),
	brand: Schema.optionalKey(Schema.String),
	last4: Schema.optionalKey(Schema.String),
	orderId: Schema.optionalKey(Schema.String),
	confirmation: Schema.optionalKey(Schema.String),
	spendRequestId: Schema.optionalKey(Schema.String),
	attemptedRails: Schema.optionalKey(
		Schema.Array(stored({ rail: PaymentRail, reason: Schema.String })),
	),
	settledAt: NonNegInt,
});
export type PurchaseReceipt = typeof PurchaseReceipt.Type;

export const WebsiteJobState = Schema.Literals([
	"accepted",
	"queued",
	"running",
	"recovering",
	"awaiting_input",
	"needs_action",
	"cancel_requested",
	"canceled",
	"failed",
	"succeeded",
]);
export type WebsiteJobState = typeof WebsiteJobState.Type;

export const WebsiteValueRef = Schema.Union([
	args({ literal: Schema.String }),
	args({ slot: NonEmptyText }),
	args({ template: Schema.String }),
]);

const WebsiteTarget = args({
	selectors: Schema.Array(WebsiteValueRef).pipe(
		Schema.check(Schema.isMinLength(1), Schema.isMaxLength(4)),
	),
});

export const WebsiteProgramStep = Schema.Union([
	args({ op: Schema.Literal("navigate"), url: WebsiteValueRef }),
	args({
		op: Schema.Literal("click"),
		target: WebsiteTarget,
		submit: Schema.optionalKey(Schema.Literal(true)),
	}),
	args({ op: Schema.Literal("fill"), target: WebsiteTarget, value: WebsiteValueRef }),
	args({ op: Schema.Literal("check"), target: WebsiteTarget, checked: Schema.Boolean }),
	args({ op: Schema.Literal("select"), target: WebsiteTarget, value: WebsiteValueRef }),
	args({ op: Schema.Literal("login"), origin: NonEmptyText }),
	args({ op: Schema.Literal("code"), origin: NonEmptyText }),
	args({ op: Schema.Literal("card"), origin: NonEmptyText }),
]);
export type WebsiteProgramStep = typeof WebsiteProgramStep.Type;

export const WebsiteProgram = args({
	format: Schema.Literal("hudson.website-operation/1"),
	name: NonEmptyText,
	goal: NonEmptyText,
	site: NonEmptyText,
	origins: Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMinLength(1))),
	input_schema: AnyObject,
	output_schema: AnyObject,
	effect: args({
		summary: NonEmptyText,
		class: Schema.Literals(["A2", "C1", "D"]),
		audience: Schema.Literals(["self", "project", "named", "public"]),
		reversible: Schema.Literals(["yes", "with_effort", "no"]),
		principal: Schema.Literal("owner"),
		route: Schema.Literal("browser"),
		destination: Schema.optionalKey(Schema.String),
		amount: Schema.optionalKey(
			args({ minor: Schema.Int, currency: CurrencyCode, known: Schema.Boolean }),
		),
	}),
	payment: Schema.optionalKey(
		args({
			merchant: NonEmptyText,
			currency: CurrencyCode,
			item: Schema.optionalKey(Schema.String),
		}),
	),
	steps: Schema.Array(WebsiteProgramStep).pipe(
		Schema.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
	),
	submit: Schema.optionalKey(NonNegInt),
	hold: Schema.optionalKey(NonNegInt),
	confirm: Schema.optionalKey(
		args({ text: WebsiteValueRef, url: Schema.optionalKey(WebsiteValueRef), timeoutMs: PosInt }),
	),
	reconcile: Schema.optionalKey(
		args({ prefix: NonNegInt, url: WebsiteValueRef, text: WebsiteValueRef }),
	),
	outputs: Schema.Array(args({ name: NonEmptyText, selector: NonEmptyText })),
	login: Schema.Boolean,
	recording: args({ steps: NonNegInt, digest: Schema.String }),
});
export type WebsiteProgram = typeof WebsiteProgram.Type;

const TabRef = Schema.Union([NonNegInt, Schema.String]);

const BpBrowserStepPartial = stored({
	tab: Schema.optionalKey(TabRef),
	completedSteps: Schema.optionalKey(Schema.Array(stored({ tool: Schema.String }))),
	warnings: Schema.optionalKey(Schema.Array(Schema.String)),
	logs: Schema.optionalKey(Schema.Array(Schema.String)),
	session: Schema.optionalKey(Schema.String),
});

export const BpBrowserCallOutcome = Schema.Union([
	BpCallOutcome,
	stored({
		state: Schema.Literal("restarted"),
		session: Schema.optionalKey(Schema.String),
		tab: Schema.optionalKey(TabRef),
	}),
	stored({
		state: Schema.Literal("guard"),
		fact: BpPageFact,
		previous: Schema.optionalKey(BpPageFact),
		resumeToken: Schema.optionalKey(Schema.String),
		screenshot: Schema.optionalKey(stored({ blob: Schema.String, mediaType: Schema.String })),
		partial: Schema.optionalKey(Schema.Union([BpCallOutcome, BpBrowserStepPartial])),
		index: Schema.optionalKey(NonNegInt),
	}),
]);
export type BpBrowserCallOutcome = typeof BpBrowserCallOutcome.Type;

export const BpCheckoutSummary = stored({
	origin: Schema.String,
	url: Schema.String,
	merchant: Schema.optionalKey(Schema.String),
	items: Schema.Array(
		stored({
			id: Schema.optionalKey(Schema.String),
			title: Schema.String,
			quantity: NonNegInt,
			unitMinor: Schema.optionalKey(NonNegInt),
		}),
	),
	subtotalMinor: Schema.optionalKey(NonNegInt),
	shippingMinor: Schema.optionalKey(NonNegInt),
	taxMinor: Schema.optionalKey(NonNegInt),
	feesMinor: Schema.optionalKey(NonNegInt),
	totalMinor: Schema.optionalKey(NonNegInt),
	currency: Schema.optionalKey(Schema.String),
	zeroCostCommitment: Schema.Boolean,
	extractedBy: Schema.Literals(["code", "model_read"]),
	modelRead: Schema.optionalKey(Schema.Array(Schema.String)),
	paymentForm: stored({
		present: Schema.Boolean,
		processor: Schema.Literals(["stripe", "braintree", "adyen", "native", "none"]),
		frames: NonNegInt,
	}),
	savedCard: Schema.optionalKey(
		stored({ brand: Schema.optionalKey(Schema.String), last4: Schema.optionalKey(Schema.String) }),
	),
	escalation: Schema.optionalKey(PaymentEscalation),
	confirmation: Schema.optionalKey(
		stored({ orderId: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String) }),
	),
});

export const BpPaymentRailPlan = stored({
	rail: PaymentRail,
	label: Schema.String,
	available: Schema.Boolean,
	reason: Schema.optionalKey(Schema.String),
	handle: Schema.optionalKey(SecretHandleIdString),
	brand: Schema.optionalKey(Schema.String),
	last4: Schema.optionalKey(Schema.String),
});

export const BpPaymentQuote = stored({
	status: Schema.Literal("quote"),
	checkout: BpCheckoutSummary,
	rails: Schema.Array(BpPaymentRailPlan),
	selected: PaymentRail,
	instrument: Schema.String,
	screenshotSha256: Schema.String,
	screenshotMediaType: Schema.optionalKey(
		Schema.Literals(["image/png", "image/jpeg", "image/webp"]),
	),
	identity: Schema.optionalKey(stored({ handle: SecretHandleIdString, label: Schema.String })),
	previous: Schema.optionalKey(stored({ totalMinor: NonNegInt, currency: Schema.String })),
});

export const BpPaymentSubmission = Schema.Union([
	stored({
		status: Schema.Literal("completed"),
		rail: PaymentRail,
		instrument: Schema.String,
		brand: Schema.optionalKey(Schema.String),
		last4: Schema.optionalKey(Schema.String),
		orderId: Schema.optionalKey(Schema.String),
		confirmation: Schema.optionalKey(Schema.String),
		spendRequestId: Schema.optionalKey(Schema.String),
		filled: Schema.Array(Schema.String),
		attempts: Schema.optionalKey(
			Schema.Array(stored({ rail: PaymentRail, reason: Schema.String })),
		),
	}),
	stored({
		status: Schema.Literal("quote_changed"),
		previous: stored({
			merchant: Schema.optionalKey(Schema.String),
			totalMinor: NonNegInt,
			currency: Schema.String,
		}),
		current: BpCheckoutSummary,
	}),
	stored({
		status: Schema.Literal("handed_off"),
		reason: PaymentEscalation,
		message: Schema.String,
		tab: Schema.optionalKey(TabRef),
		liveView: Schema.optionalKey(Schema.String),
		attempts: Schema.optionalKey(
			Schema.Array(stored({ rail: PaymentRail, reason: Schema.String })),
		),
	}),
	stored({ status: Schema.Literal("declined"), rail: PaymentRail, message: Schema.String }),
	stored({ status: Schema.Literal("not_placed"), message: Schema.String }),
]);

export const BpHelloParams = args({
	protocol: Schema.Array(Schema.String),
	ticket: Schema.String,
	threadId: Schema.Union([ThreadIdString, Schema.Literal("host")]),
	runnerInstanceId: Schema.Union([
		RunnerInstanceIdString,
		Schema.String.pipe(Schema.check(Schema.isPattern(/^dmn_[A-Za-z0-9_-]{22}$/u))),
	]),
});
export const BpHelloResult = stored({
	protocol: Schema.String,
	brokerEpoch: NonNegInt,
	catalogueRev: Schema.String,
});

export const BpCatalogViewParams = args({ spec: BpViewSpec });
export const BpCatalogViewResult = stored({ viewId: Schema.String, catalogueRev: Schema.String });

export const BpCatalogSearchParams = args({
	mcpOnly: Schema.optionalKey(Schema.Boolean),
	offset: Schema.optionalKey(NonNegInt),
	native: Schema.optionalKey(Schema.Union([Hex64, McpNativeSearchCards])),
	viewId: Schema.String,
	query: Schema.String,
	limit: Schema.optionalKey(PosInt.pipe(Schema.check(Schema.isLessThanOrEqualTo(20)))),
});
export const BpCatalogSearchResult = stored({
	cards: Schema.optionalKey(Schema.Array(BpCapabilityCard)),
	nativeKey: Schema.optionalKey(Hex64),
	reloadNative: Schema.optionalKey(Schema.Boolean),
	catalogueRev: Schema.String,
	rows: Schema.Array(BpSearchRow),
	total: Schema.optionalKey(NonNegInt),
	missing: Schema.optionalKey(Schema.Array(Schema.String)),
	nearest: Schema.optionalKey(Schema.Array(Schema.String)),
	pending: Schema.Array(Schema.String),
	connect: Schema.Array(BpSearchRow),
});

export const BpCatalogCardParams = args({
	viewId: Schema.String,
	ids: Schema.optionalKey(Schema.Array(Schema.String)),
	names: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const BpCatalogCardResult = stored({
	cards: Schema.Array(BpCapabilityCard),
	missing: Schema.Array(Schema.String),
	reasons: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			stored({ setting: Schema.Literals(["ownerOff", "rolePolicy.deny"]), pattern: Schema.String }),
		),
	),
});

export const BpCatalogSummaryParams = args({ viewId: Schema.String });
export const BpCatalogSummaryResult = stored({
	hostSupports: Schema.optionalKey(Schema.Array(BpCatalogueHostRequirement)),
	webSearch: Schema.optionalKey(Schema.Literals(["configured", "unconfigured", "ambiguous"])),
	catalogueRev: Schema.String,
	descriptionDigests: Schema.optionalKey(Schema.Record(Schema.String, Hex64)),
	namespaces: Schema.Array(
		stored({
			name: Schema.String,
			kind: Schema.Literals(["builtin", "mcp"]),
			summary: Schema.String,
			tools: Schema.Array(Schema.String),
			state: BpAvailability,
		}),
	),
	team: Schema.Boolean,
});

export const BpCatalogChangesParams = args({ viewId: Schema.String, since: Schema.String });
export const BpCatalogChangesResult = stored({
	catalogueRev: Schema.String,
	added: Schema.Array(Schema.String),
	signedIn: Schema.Array(Schema.String),
	removed: Schema.Array(Schema.String),
});

export const BpSkillsResolveParams = args({
	threadId: ThreadIdString,
	scope: stored({
		project: Schema.optionalKey(Schema.String),
		role: Schema.optionalKey(Schema.String),
		workspace: Schema.optionalKey(Schema.String),
	}),
});
export const BpSkillsResolveResult = stored({
	skills: Schema.Array(
		stored({
			name: Schema.String,
			rev: Schema.String,
			scope: Schema.String,
			origin: Schema.String,
			description: Schema.String,
			files: NonNegInt,
			loads30d: Schema.optionalKey(NonNegInt),
			source: Schema.optionalKey(Schema.String),
			server: Schema.optionalKey(Schema.String),
			writtenAt: Schema.optionalKey(Schema.String),
			tags: Schema.optionalKey(Schema.Array(Schema.String)),
			roles: Schema.optionalKey(Schema.Array(Schema.String)),
			requires: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
			implicit: Schema.optionalKey(Schema.Boolean),
			userInvocable: Schema.optionalKey(Schema.Boolean),
			tools: Schema.optionalKey(
				Schema.Array(
					stored({
						name: Schema.String,
						description: Schema.String,
						parameters: AnyObject,
						script: Schema.String,
						engine: Schema.optionalKey(Schema.String),
						output_schema: Schema.optionalKey(AnyObject),
					}),
				),
			),
		}),
	),
});

export const BpServersAddParams = args({
	...BpCallRef.fields,
	entry: Schema.Union([BpMcpServerEntry, stored({ service: Schema.String })]),
	scope: SkillScope,
});
export const BpServersAddResult = stored({
	tools: Schema.optionalKey(Schema.Array(Schema.String)),
	skills: Schema.optionalKey(Schema.Array(Schema.String)),
	server: Schema.String,
	recordId: Schema.optionalKey(Schema.String),
	state: Schema.Literals(["ready", "connecting", "auth_required", "failed"]),
	reason: Schema.optionalKey(Schema.String),
});

export const BpServersRemoveParams = args({ ...BpCallRef.fields, server: Schema.String });
export const BpServersRemoveResult = stored({
	recordId: Schema.optionalKey(Schema.String),
	removed: Schema.Boolean,
});

export const BpServersAuthParams = args({
	...BpServersRemoveParams.fields,
	session: Schema.optionalKey(Schema.String),
});
export const BpServersAuthResult = stored({
	state: Schema.Literals(["signed_in", "opened", "owner_needed", "not_required"]),
	reason: Schema.optionalKey(Schema.String),
	url: Schema.optionalKey(Schema.String),
});

const BpMcpStagedFile = stored({
	id: Schema.String,
	name: Schema.String,
	mimeType: Schema.String,
	size: NonNegInt,
	digest: Schema.String,
	blob: Schema.String,
});

export const BpMcpCallParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	cardId: Schema.String,
	viewId: Schema.optionalKey(Schema.String),
	sourceId: Schema.optionalKey(Schema.String),
	sourceRevision: Schema.optionalKey(Schema.String),
	definitionDigest: Schema.optionalKey(Schema.String),
	server: Schema.String,
	tool: Schema.String,
	args: JsonValue,
	argsDigest: Schema.String,
	files: Schema.optionalKey(Schema.Array(BpMcpStagedFile)),
	timeoutMs: Schema.optionalKey(NonNegInt),
	origin: Schema.Literals(["model", "app"]),
});
const BpMcpCallResult = BpCallOutcome;

export const BpMcpResumeParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	server: Schema.String,
	tool: Schema.String,
	round: NonNegInt,
	requestState: Schema.Union([Schema.String, stored({ blob: Schema.String })]),
	taskId: Schema.optionalKey(Schema.String),
});
const BpMcpResumeResult = BpCallOutcome;

export const BpMcpFormBinding = args({ threadId: ThreadIdString, forCallId: NonEmptyText });
export const BpMcpFormDetails = stored({
	forCallId: NonEmptyText,
	round: PosInt,
	server: NonEmptyText,
	destination: NonEmptyText,
	elicitation: JsonObject,
});

export const BpMcpSecretsParams = args({
	threadId: ThreadIdString,
	forCallId: NonEmptyText,
	requestId: UuidV7,
	interactionId: InteractionIdString,
	round: PosInt,
	remember: Schema.Boolean,
	fields: Schema.Record(NonEmptyText, Schema.String),
});
export const BpOwnerMcpSecretHandles = stored({
	handles: Schema.Record(NonEmptyText, SecretHandleIdString),
});

export const BpMcpAnswerParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	round: NonNegInt,
	action: Schema.Literals(["accept", "decline", "cancel"]),
	content: Schema.optionalKey(JsonValue),
	server: Schema.optionalKey(Schema.String),
});
const BpMcpAnswerResult = BpCallOutcome;

export const BpMcpCancelParams = BpCallRef;
export const BpMcpCancelResult = stored({
	state: Schema.Literals(["cancelled", "completed", "unknown"]),
});

export const BpMcpAckParams = BpCallRef;
const BpMcpAckResult = stored({});

export const BpMcpResourcesListParams = args({
	threadId: ThreadIdString,
	viewId: Schema.String,
	server: Schema.optionalKey(Schema.String),
	cursor: Schema.optionalKey(Schema.String),
});
export const BpMcpResourcesListResult = stored({
	resources: Schema.Array(
		stored({
			server: Schema.String,
			uri: Schema.String,
			name: Schema.optionalKey(Schema.String),
			mimeType: Schema.optionalKey(Schema.String),
		}),
	),
	nextCursor: Schema.optionalKey(Schema.String),
});

export const BpMcpResourcesReadParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	server: Schema.String,
	uri: Schema.String,
});
const BpMcpResourcesReadResult = BpCallOutcome;

export const BpMcpPromptsListParams = args({ threadId: ThreadIdString, viewId: Schema.String });
export const BpMcpPromptsListResult = stored({
	prompts: Schema.Array(
		stored({
			server: Schema.String,
			name: Schema.String,
			description: Schema.optionalKey(Schema.String),
			arguments: Schema.optionalKey(
				Schema.Array(
					stored({
						name: Schema.String,
						description: Schema.optionalKey(Schema.String),
						required: Schema.optionalKey(Schema.Boolean),
					}),
				),
			),
		}),
	),
});

export const BpMcpPromptsGetParams = args({
	threadId: ThreadIdString,
	viewId: Schema.optionalKey(Schema.String),
	server: Schema.String,
	name: Schema.String,
	arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export const BpMcpPromptsGetResult = stored({
	messages: Schema.Array(
		stored({ role: Schema.Literals(["user", "assistant"]), content: Schema.Array(BpContent) }),
	),
});

export const BpMcpCompleteParams = args({
	threadId: ThreadIdString,
	viewId: Schema.optionalKey(Schema.String),
	server: Schema.String,
	ref: JsonValue,
	argument: stored({ name: Schema.String, value: Schema.String }),
});
export const BpMcpCompleteResult = stored({
	values: Schema.Array(Schema.String),
	hasMore: Schema.Boolean,
});

export const BpAppsRequestParams = Schema.Union([
	args({
		threadId: ThreadIdString,
		appInstanceId: NonEmptyText,
		params: JsonValue,
		method: Schema.Literal("tools/call"),
		callId: NonEmptyText,
	}),
	args({
		threadId: ThreadIdString,
		appInstanceId: NonEmptyText,
		params: JsonValue,
		method: Schema.Literals([
			"resources/read",
			"resources/list",
			"resources/templates/list",
			"prompts/list",
			"ui/message",
			"ui/update-model-context",
		]),
		callId: Schema.optionalKey(NonEmptyText),
	}),
]);
export const BpAppsRequestResult = stored({ result: JsonValue });

export const BpWebSearchParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	query: Schema.String,
	maxResults: NonNegInt,
});
const BpWebSearchResult = BpCallOutcome;

export const BpWebFetchParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	url: Schema.String,
	format: Schema.Literals(["markdown", "text", "raw", "jsonld"]),
	offset: Schema.optionalKey(NonNegInt),
});
const BpWebFetchResult = BpCallOutcome;

export const BpWebStructuredParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	url: Schema.String,
});
const BpWebStructuredResult = BpCallOutcome;

export const BpBrowserRunParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	commands: Schema.Array(Schema.String),
	session: Schema.optionalKey(Schema.String),
	expectedSession: Schema.optionalKey(Schema.String),
	timeoutMs: Schema.optionalKey(NonNegInt),
	resumeAfter: Schema.optionalKey(NonNegInt),
	resumeDigest: Schema.optionalKey(Hex64),
});
const BpBrowserRunResult = Schema.Union([
	BpCallOutcome,
	stored({ state: Schema.Literal("restarted"), session: Schema.String }),
	stored({
		state: Schema.Literal("guard"),
		index: NonNegInt,
		fact: BpPageFact,
		previous: Schema.optionalKey(BpPageFact),
		partial: BpCallOutcome,
	}),
]);

export const BpBrowserExtractParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	session: Schema.optionalKey(Schema.String),
	schema: JsonValue,
	selector: Schema.optionalKey(Schema.String),
});
const BpBrowserExtractResult = BpCallOutcome;

export const BpBrowserLoginParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	session: Schema.optionalKey(Schema.String),
	target: Schema.optionalKey(Schema.String),
	tab: Schema.optionalKey(TabRef),
	origin: Schema.optionalKey(Schema.String),
	site: Schema.optionalKey(Schema.String),
	handle: Schema.optionalKey(SecretHandleIdString),
});
export const BpBrowserLoginResult = stored({
	status: Schema.Literals([
		"filled",
		"ambiguous",
		"passkey_required",
		"no_item",
		"vault_locked",
		"auth_denied",
		"rate_limited",
	]),
	filled: Schema.optionalKey(Schema.Literal(1)),
	origin: Schema.optionalKey(ValidUrl),
	handle: Schema.optionalKey(SecretHandleIdString),
	hasTotp: Schema.optionalKey(Schema.Boolean),
	kind: Schema.optionalKey(Schema.Literal("passkey_required")),
	matches: Schema.optionalKey(Schema.Array(BpSecretMatchSummary)),
	retryAfterMs: Schema.optionalKey(NonNegInt),
	detail: Schema.optionalKey(Schema.String),
});

export const BpBrowserCodeParams = BpBrowserLoginParams;
export const BpBrowserCodeResult = stored({
	status: Schema.Literals([
		"filled",
		"entered",
		"ambiguous",
		"no_code",
		"expired",
		"no_item",
		"vault_locked",
		"auth_denied",
		"rate_limited",
	]),
	filled: Schema.optionalKey(Schema.Literal(1)),
	origin: Schema.optionalKey(ValidUrl),
	handle: Schema.optionalKey(SecretHandleIdString),
	matches: Schema.optionalKey(Schema.Array(BpSecretMatchSummary)),
	retryAfterMs: Schema.optionalKey(NonNegInt),
	detail: Schema.optionalKey(Schema.String),
});

export const BpBrowserHandoffParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	session: Schema.optionalKey(Schema.String),
	reason: Schema.Literals(["passkey", "captcha", "device_prompt", "other"]),
	phase: Schema.Literals(["begin", "end"]),
	message: Schema.optionalKey(NonEmptyText),
	url: Schema.optionalKey(ValidUrl),
	timeoutSeconds: Schema.optionalKey(PosInt),
});
export const BpBrowserHandoffResult = stored({
	outcome: Schema.optionalKey(Schema.String),
	liveView: Schema.optionalKey(Schema.String),
	changed: Schema.optionalKey(Schema.String),
});

export const BpBrowserSessionsParams = ThreadParams;
export const BpBrowserSessionsResult = stored({
	sessions: Schema.Array(
		stored({
			session: Schema.String,
			profile: Schema.String,
			url: Schema.optionalKey(Schema.String),
			startedAt: NonNegInt,
		}),
	),
});

export const BpBrowserCloseParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	session: Schema.String,
});
const BpBrowserCloseResult = stored({});

export const BpBrowserCallParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	tool: NonEmptyText,
	arguments: Schema.optionalKey(JsonObject),
	args: Schema.optionalKey(JsonObject),
	target: Schema.optionalKey(Schema.String),
	tab: Schema.optionalKey(TabRef),
	expectedTab: Schema.optionalKey(TabRef),
	profile: Schema.optionalKey(Schema.String),
	resumeToken: Schema.optionalKey(Schema.String),
	timeoutMs: Schema.optionalKey(NonNegInt),
	requestId: Schema.optionalKey(Schema.String),
});
const BpBrowserCallResult = BpBrowserCallOutcome;

export const BpBrowserExecuteParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	code: NonEmptyText,
	tab: Schema.optionalKey(TabRef),
	target: Schema.optionalKey(Schema.String),
	profile: Schema.optionalKey(Schema.String),
	resumeToken: Schema.optionalKey(Schema.String),
	timeoutMs: Schema.optionalKey(NonNegInt),
	requestId: Schema.optionalKey(Schema.String),
});
const BpBrowserExecuteResult = BpBrowserCallOutcome;

export const BpBrowserTabsParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	action: Schema.optionalKey(Schema.Literals(["list", "new", "close"])),
	target: Schema.optionalKey(Schema.String),
	url: Schema.optionalKey(Schema.String),
	id: Schema.optionalKey(Schema.String),
	tab: Schema.optionalKey(TabRef),
	tabs: Schema.optionalKey(Schema.Array(TabRef)),
	group: Schema.optionalKey(Schema.String),
	idleMinutes: Schema.optionalKey(NonNegNum),
	allowedOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
	readOnly: Schema.optionalKey(Schema.Boolean),
	keepVisible: Schema.optionalKey(Schema.Boolean),
	keepOpen: Schema.optionalKey(Schema.Boolean),
	browser: Schema.optionalKey(Schema.String),
	newWindow: Schema.optionalKey(Schema.Boolean),
	windowOf: Schema.optionalKey(TabRef),
	profile: Schema.optionalKey(Schema.String),
	requestId: Schema.optionalKey(Schema.String),
});
const BpBrowserTabsResult = BpCallOutcome;

export const BpBrowserStatusParams = args({
	threadId: Schema.optionalKey(ThreadIdString),
	profile: Schema.optionalKey(Schema.String),
});
export const BpBrowserStatusResult = stored({
	connected: Schema.Boolean,
	pairingState: Schema.optionalKey(Schema.String),
	nextStep: Schema.optionalKey(Schema.NullOr(Schema.String)),
	browsers: Schema.optionalKey(Schema.Array(JsonValue)),
	tabs: Schema.Array(JsonValue),
	extension: Schema.optionalKey(JsonValue),
	relay: Schema.optionalKey(JsonValue),
	leases: Schema.optionalKey(Schema.Array(JsonValue)),
});

export const BpBrowserSettingsParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	set: Schema.optionalKey(JsonObject),
	target: Schema.optionalKey(Schema.String),
	profile: Schema.optionalKey(Schema.String),
	requestId: Schema.optionalKey(Schema.String),
});
const BpBrowserSettingsResult = BpCallOutcome;

export const BpBrowserDemonstrateParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	tab: Schema.optionalKey(TabRef),
	message: Schema.optionalKey(Schema.String),
	instructions: Schema.optionalKey(Schema.String),
	timeoutSeconds: Schema.optionalKey(PosInt),
	target: Schema.optionalKey(Schema.String),
	profile: Schema.optionalKey(Schema.String),
	requestId: Schema.optionalKey(Schema.String),
});
export const BpBrowserDemonstrateResult = stored({
	demonstration: Schema.optionalKey(NonEmptyText),
	startedUrl: Schema.optionalKey(ValidUrl),
	outcome: Schema.String,
	steps: Schema.Array(JsonValue),
	summary: Schema.Array(Schema.String),
	tab: Schema.optionalKey(TabRef),
});

export const BpBrowserPayParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	tab: Schema.optionalKey(TabRef),
	target: Schema.optionalKey(Schema.String),
	expectedOrigin: Schema.optionalKey(Schema.String),
	cardSecretRef: Schema.optionalKey(Schema.String),
	instrument: Schema.optionalKey(Schema.String),
	expectedTotalMinor: Schema.optionalKey(Schema.Finite),
	expectedCurrency: Schema.optionalKey(Schema.String),
	expectedDigest: Schema.optionalKey(Schema.String),
	fields: Schema.optionalKey(Schema.Array(JsonValue)),
	submit: Schema.optionalKey(Schema.Boolean),
	profile: Schema.optionalKey(Schema.String),
	resumeToken: Schema.optionalKey(Schema.String),
	requestId: Schema.optionalKey(Schema.String),
	phase: Schema.optionalKey(Schema.Literals(["quote", "submit", "reconcile"])),
	session: Schema.optionalKey(Schema.String),
	rails: Schema.optionalKey(Schema.Array(PaymentRail)),
	identityHandle: Schema.optionalKey(SecretHandleIdString),
	envelopeId: Schema.optionalKey(PurchaseEnvelopeId),
	expectedMerchant: Schema.optionalKey(Schema.String),
});
const BpBrowserPayResult = BpBrowserCallOutcome;

export const BpPaymentLinkTokenParams = args({
	threadId: ThreadIdString,
	envelopeId: PurchaseEnvelopeId,
	amountMinor: NonNegInt,
	currency: Schema.String,
	merchantName: Schema.String,
	merchantUrl: Schema.String,
	networkId: Schema.optionalKey(Schema.String),
	items: Schema.optionalKey(
		Schema.Array(stored({ title: Schema.String, quantity: NonNegInt, unitMinor: NonNegInt })),
	),
});
export const BpPaymentLinkTokenResult = Schema.Union([
	stored({ status: Schema.Literal("issued"), spendRequestId: Schema.String }),
	stored({
		status: Schema.Literals(["unavailable", "limit_exceeded", "region_unsupported", "declined"]),
		message: Schema.String,
	}),
]);

export const BpComputerStatusParams = ThreadParams;
export const BpComputerStatusResult = stored({
	hosts: Schema.Array(
		stored({
			host: Schema.String,
			state: Schema.Literals([
				"ready",
				"not_installed",
				"launch_failed",
				"host_offline",
				"needs_grant",
			]),
			connect: Schema.optionalKey(BpComputerSetupLink),
			versions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
			surfaces: Schema.optionalKey(Schema.Array(Schema.String)),
			reason: Schema.optionalKey(Schema.String),
		}),
	),
});

export const BpComputerToolsParams = args({
	threadId: ThreadIdString,
	host: Schema.optionalKey(Schema.String),
});
export const BpComputerToolsResult = Schema.Union([
	stored({
		host: Schema.String,
		tools: Schema.Array(
			stored({ name: Schema.String, description: Schema.String, inputSchema: JsonObject }),
		),
	}),
	BpComputerUnavailable,
]);

export const BpComputerCallParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	host: Schema.optionalKey(Schema.String),
	tool: Schema.String,
	args: JsonObject,
	argsDigest: Schema.String,
});
export const BpComputerCallResult = Schema.Union([BpCallOutcome, BpComputerUnavailable]);

export const BpComputerResetParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	host: Schema.optionalKey(Schema.String),
});
const BpComputerResetResult = stored({});

export const BpWebsiteCallParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	tool: Schema.String,
	args: JsonValue,
});
const BpWebsiteCallResult = BpCallOutcome;

export const BpGitCredentialParams = args({
	threadId: ThreadIdString,
	host: Schema.String,
	path: Schema.String,
});
export const BpGitCredentialResult = Schema.Union([
	stored({
		username: Schema.String,
		password: Schema.String,
		expiresAt: Schema.optionalKey(NonNegInt),
	}),
	stored({ none: Schema.Literal(true) }),
]);

export const BpTranscribeParams = args({
	threadId: Schema.optionalKey(ThreadIdString),
	blob: Schema.optionalKey(Schema.String),
	language: Schema.optionalKey(Schema.String),
	mimeType: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
	),
	model: Schema.optionalKey(Schema.String),
});
export const BpTranscribeResult = Schema.Union([
	stored({
		text: Schema.String,
		language: Schema.String,
		segments: Schema.Array(stored({ startMs: NonNegInt, endMs: NonNegInt, text: Schema.String })),
	}),
	stored({ unavailable: Schema.Literal(true) }),
]);

export const BpPrecheckRunParams = args({
	source: Schema.String,
	query: JsonValue,
	cursor: Schema.optionalKey(Schema.String),
});
export const BpPrecheckRunResult = stored({ count: NonNegInt, cursor: Schema.String });

export const BpSecretHandleForNameParams = args({
	name: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u))),
});

const OwnerSecretName = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u)),
);
export const BpOwnerSecretSetParams = args({
	name: OwnerSecretName,
	value: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(65536))),
	origin: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(2048)))),
	username: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isPattern(/^[^\p{Cc}]{1,256}$/u))),
	),
	card: Schema.optionalKey(
		args({
			number: Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{12,19}$/u))),
			expMonth: Schema.String.pipe(Schema.check(Schema.isPattern(/^(?:0?[1-9]|1[0-2])$/u))),
			expYear: Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{2}(?:\d{2})?$/u))),
			cvc: Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{3,4}$/u))),
			brand: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(32)))),
		}),
	),
});
export const BpOwnerSecretDeleteParams = args({ name: OwnerSecretName });
const BpOwnerSecretDeleteResult = stored({ deleted: Schema.Boolean });
const BpOwnerSecretListResult = stored({
	items: Schema.Array(
		stored({
			name: Schema.String,
			handle: SecretHandleIdString,
			setAt: NonNegInt,
			origin: Schema.optionalKey(Schema.String),
		}),
	),
});

const OwnerServerName = Schema.String.pipe(
	Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
);
const OwnerGrantKey = Schema.String.pipe(
	Schema.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
);
export const BpOwnerServersListResult = stored({
	servers: Schema.Array(
		stored({
			name: Schema.String,
			state: Schema.Literals(["ready", "failed", "suspended", "auth_required"]),
			reason: Schema.optionalKey(Schema.String),
			toolCount: NonNegInt,
			lastHandshakeAt: Schema.optionalKey(NonNegInt),
			auth: stored({
				state: Schema.Literals(["none", "signed_out", "pending", "signed_in"]),
				scopes: Schema.optionalKey(Schema.Array(Schema.String)),
			}),
		}),
	),
});
export const BpOwnerServerProbeParams = args({ entry: BpMcpServerEntry });
export const BpOwnerServerProbeResult = Schema.Union([
	stored({
		ok: Schema.Literal(true),
		era: Schema.String,
		toolCount: NonNegInt,
		instructions: Schema.optionalKey(Schema.String),
	}),
	stored({ ok: Schema.Literal(false), stage: Schema.String, error: Schema.String }),
]);
export const BpOwnerServerParams = args({ server: OwnerServerName });
export const BpOwnerServerToolsResult = stored({
	tools: Schema.Array(
		stored({
			name: Schema.String,
			title: Schema.optionalKey(Schema.String),
			description: Schema.optionalKey(Schema.String),
			readOnly: Schema.Boolean,
			modelVisible: Schema.Boolean,
		}),
	),
});
export const BpOwnerServerRestartResult = stored({
	state: Schema.String,
	reason: Schema.optionalKey(Schema.String),
});
export const BpOwnerAuthBeginParams = args({
	grant: OwnerGrantKey,
	issuer: ValidUrl,
	resource: Schema.String,
	scopes: Schema.Array(Schema.String),
	clientId: Schema.optionalKey(NonEmptyText),
	secretName: Schema.optionalKey(OwnerSecretName),
});
export const BpOwnerAuthBeginResult = stored({
	flowId: Schema.String,
	authoriseUrl: Schema.String,
	redirect: Schema.String,
	expiresAt: NonNegInt,
});
export const BpOwnerAuthFlowParams = args({ flowId: NonEmptyText });
export const BpOwnerAuthStatusResult = stored({
	state: Schema.Literals(["pending", "signed_in", "failed", "cancelled", "expired"]),
	grant: Schema.String,
	error: Schema.optionalKey(Schema.String),
});
export const BpOwnerSignOutParams = args({ grant: OwnerGrantKey });
const BpOwnerSignOutResult = stored({ revoked: Schema.Boolean });
export const BpOwnerSkillInstallParams = args({ source: NonEmptyText });
export const BpOwnerSkillInstallResult = stored({
	name: Schema.String,
	rev: Schema.String,
	description: Schema.String,
	diagnostics: Schema.Array(Schema.String),
});
export const BpOwnerSkillBindParams = args({
	name: NonEmptyText,
	rev: Schema.NullOr(NonEmptyText),
});
export const BpOwnerSkillListParams = args({
	query: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(PosInt),
});
export const BpOwnerSkillListResult = stored({
	catalog: Schema.Array(
		stored({
			name: Schema.String,
			source: Schema.String,
			description: Schema.String,
			installs: Schema.optionalKey(NonNegInt),
		}),
	),
	skills: Schema.Array(
		stored({
			name: Schema.String,
			rev: Schema.String,
			origin: Schema.String,
			description: Schema.String,
			source: Schema.optionalKey(Schema.String),
		}),
	),
});

export const BpSecretsListParams = args({
	threadId: ThreadIdString,
	query: Schema.optionalKey(Schema.String),
	category: Schema.optionalKey(
		Schema.Literals([
			"login",
			"credit_card",
			"identity",
			"api_credential",
			"password",
			"secure_note",
			"other",
		]),
	),
	origin: Schema.optionalKey(Schema.String),
	vault: Schema.optionalKey(Schema.String),
});
const BpSecretsListResult = stored({ items: Schema.Array(BpSecretMatchSummary) });
const { threadId: _secretsListThread, ...ownerSecretFilter } = BpSecretsListParams.fields;
export const BpOwnerSecretMetadataParams = args(ownerSecretFilter);

const OwnerSecretProviders = Schema.Array(
	stored({
		provider: BpSecretProviderKind,
		state: Schema.String,
		desktopEnabled: Schema.Boolean,
		desktopAccount: Schema.optionalKey(Schema.String),
		serviceAccountConfigured: Schema.Boolean,
		allowedVaults: Schema.Array(Schema.String),
		lastRefreshedAt: Schema.optionalKey(NonNegInt),
		detail: Schema.optionalKey(Schema.String),
	}),
);
const BpOwnerSecretProvidersResult = stored({
	providers: OwnerSecretProviders,
	onePasswordMcp: stored({ detected: Schema.Boolean, path: Schema.optionalKey(Schema.String) }),
});
export const BpOwnerSecretConfigureParams = args({
	desktopEnabled: Schema.optionalKey(Schema.Boolean),
	desktopAccount: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(256)))),
	serviceAccountToken: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(8192))),
	),
	clearServiceAccountToken: Schema.optionalKey(Schema.Boolean),
	allowedVaults: Schema.optionalKey(
		Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)))),
	),
});
const BpOwnerSecretConfigureResult = stored({
	configured: Schema.Boolean,
	providers: OwnerSecretProviders,
});
export const BpOwnerSecretRefreshParams = args({ force: Schema.optionalKey(Schema.Boolean) });
const BpOwnerSecretRefreshResult = stored({
	refreshedAt: NonNegInt,
	itemCount: NonNegInt,
	providers: OwnerSecretProviders,
});

export const BpSecretsResolveAndFillParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	session: Schema.optionalKey(Schema.String),
	target: Schema.optionalKey(Schema.String),
	tab: Schema.optionalKey(TabRef),
	expectedOrigin: Schema.optionalKey(Schema.String),
	kind: BpSecretResolveKind,
	handle: Schema.optionalKey(SecretHandleIdString),
});
export const BpSecretsResolveAndFillResult = stored({
	status: Schema.Literals([
		"filled",
		"ambiguous",
		"passkey_required",
		"no_item",
		"no_code",
		"expired",
		"vault_locked",
		"auth_denied",
		"rate_limited",
		"origin_mismatch",
	]),
	filled: Schema.optionalKey(NonNegInt),
	roles: Schema.optionalKey(Schema.Array(Schema.String)),
	origin: Schema.optionalKey(ValidUrl),
	handle: Schema.optionalKey(SecretHandleIdString),
	hasTotp: Schema.optionalKey(Schema.Boolean),
	kind: Schema.optionalKey(Schema.Literal("passkey_required")),
	matches: Schema.optionalKey(Schema.Array(BpSecretMatchSummary)),
	retryAfterMs: Schema.optionalKey(NonNegInt),
	detail: Schema.optionalKey(Schema.String),
});

export const BpSecretsResolveForRemoteFillParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	expectedOrigin: Schema.String,
	kind: BpSecretResolveKind,
	handle: Schema.optionalKey(SecretHandleIdString),
});

const BpSecretsResolveForRemoteFillField = stored({
	role: Schema.String,
	value: Schema.String,
	selector: Schema.optionalKey(Schema.String),
});

export const BpSecretsResolveForRemoteFillResult = stored({
	status: Schema.Literals([
		"resolved",
		"ambiguous",
		"passkey_required",
		"no_item",
		"no_code",
		"expired",
		"vault_locked",
		"auth_denied",
		"rate_limited",
		"origin_mismatch",
	]),
	origin: Schema.optionalKey(ValidUrl),
	handle: Schema.optionalKey(SecretHandleIdString),
	hasTotp: Schema.optionalKey(Schema.Boolean),
	fields: Schema.optionalKey(Schema.Array(BpSecretsResolveForRemoteFillField)),
	kind: Schema.optionalKey(Schema.Literal("passkey_required")),
	matches: Schema.optionalKey(Schema.Array(BpSecretMatchSummary)),
	retryAfterMs: Schema.optionalKey(NonNegInt),
	detail: Schema.optionalKey(Schema.String),
});

const ExtensionIdleCloseMinutes = Schema.NullOr(Schema.Literals([10, 30, 60]));
export const BpExtensionSettings = stored({
	humanInput: Schema.Boolean,
	idleCloseMinutes: ExtensionIdleCloseMinutes,
});
export const BpBrowserOwnerSettingsParams = args({
	humanInput: Schema.optionalKey(Schema.Boolean),
	idleCloseMinutes: Schema.optionalKey(ExtensionIdleCloseMinutes),
});
export const BpBrowserOwnerPairBeginParams = args({
	receipt: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
});
export const BpBrowserOwnerPairBeginResult = stored({
	code: Schema.String,
	display: Schema.String,
	expiresAt: NonNegInt,
	ttlMs: NonNegInt,
	port: Schema.optionalKey(NonNegInt),
	extensionIds: Schema.Array(Schema.String),
	storeId: Schema.optionalKey(Schema.String),
});
export const BpBrowserOwnerPairListResult = stored({
	relay: Schema.Literals(["running", "stopped", "not_installed"]),
	pairings: Schema.Array(
		stored({
			key: Schema.String,
			pairedAt: NonNegInt,
			lastSeen: Schema.optionalKey(NonNegInt),
			id: Schema.optionalKey(Schema.String),
			name: Schema.optionalKey(Schema.String),
			connected: Schema.Boolean,
			tabs: NonNegInt,
		}),
	),
	pendingCodes: NonNegInt,
	headless: Schema.Literals(["available", "unavailable", "unknown"]),
	chromium: Schema.optionalKey(Schema.String),
	extensionSettings: BpExtensionSettings,
	detail: Schema.optionalKey(Schema.String),
});
export const BpBrowserOwnerPairRevokeParams = args({
	key: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
});
export const BpBrowserOwnerPairRevokeResult = stored({
	revoked: Schema.Boolean,
	dropped: Schema.Boolean,
});

const nativeBrowserRelayTools = ["tabs", "status", "settings", "handoff", "demonstrate"] as const;

const nativeBrowserPageTools = [
	"navigate",
	"snapshot",
	"click",
	"fill",
	"type",
	"press",
	"select",
	"hover",
	"drag",
	"scroll",
	"wait_for",
	"dialog",
	"upload",
	"eval",
	"emulate",
	"webmcp",
] as const;

const nativeBrowserCaptureTools = [
	"screenshot",
	"screenshot_diff",
	"pdf",
	"network",
	"console",
	"recording",
] as const;

const nativeBrowserScriptTools = ["execute"] as const;

export const nativeBrowserTools = [
	...nativeBrowserRelayTools,
	...nativeBrowserPageTools,
	...nativeBrowserCaptureTools,
	...nativeBrowserScriptTools,
] as const;

export type NativeBrowserToolName = (typeof nativeBrowserTools)[number];
type NativeBrowserToolCategory = "relay" | "page" | "capture" | "script";
export type NativeBrowserSurface = "plain" | "execute" | "all";

export interface NativeBrowserToolSpec {
	readonly name: NativeBrowserToolName;
	readonly category: NativeBrowserToolCategory;
	readonly agentName: string;
	readonly surfaces: readonly NativeBrowserSurface[];
}

export const nativeBrowserToolRegistry: readonly NativeBrowserToolSpec[] = Object.freeze(
	nativeBrowserTools.map((name): NativeBrowserToolSpec => {
		const category: NativeBrowserToolCategory = (
			nativeBrowserRelayTools as readonly string[]
		).includes(name)
			? "relay"
			: (nativeBrowserPageTools as readonly string[]).includes(name)
				? "page"
				: (nativeBrowserCaptureTools as readonly string[]).includes(name)
					? "capture"
					: "script";
		const surfaces: readonly NativeBrowserSurface[] =
			name === "execute"
				? ["execute", "all"]
				: name === "status" || name === "tabs"
					? ["plain", "execute", "all"]
					: ["plain", "all"];
		return Object.freeze({ name, category, agentName: `browser_${name}`, surfaces });
	}),
);

const brokerMethods = {
	"secrets.list": { params: BpSecretsListParams, result: BpSecretsListResult },
	"secrets.resolveAndFill": {
		params: BpSecretsResolveAndFillParams,
		result: BpSecretsResolveAndFillResult,
	},
	"secrets.resolveForRemoteFill": {
		params: BpSecretsResolveForRemoteFillParams,
		result: BpSecretsResolveForRemoteFillResult,
	},
	"secrets.resolveForCommand": { params: OwnerSecretHandleParams, result: OwnerSecretHandle },
	"payment.linkToken": { params: BpPaymentLinkTokenParams, result: BpPaymentLinkTokenResult },
	"secrets.handleForName": { params: BpSecretHandleForNameParams, result: OwnerSecretHandle },
	"secrets.owner.set": { params: BpOwnerSecretSetParams, result: OwnerSecretHandle },
	"secrets.owner.delete": { params: BpOwnerSecretDeleteParams, result: BpOwnerSecretDeleteResult },
	"secrets.owner.list": { params: args({}), result: BpOwnerSecretListResult },
	"secrets.owner.metadata": { params: BpOwnerSecretMetadataParams, result: BpSecretsListResult },
	"secrets.owner.providers": { params: args({}), result: BpOwnerSecretProvidersResult },
	"secrets.owner.configure": {
		params: BpOwnerSecretConfigureParams,
		result: BpOwnerSecretConfigureResult,
	},
	"secrets.owner.refresh": {
		params: BpOwnerSecretRefreshParams,
		result: BpOwnerSecretRefreshResult,
	},
	"browser.owner.pair.begin": {
		params: BpBrowserOwnerPairBeginParams,
		result: BpBrowserOwnerPairBeginResult,
	},
	"browser.owner.pair.list": { params: args({}), result: BpBrowserOwnerPairListResult },
	"browser.owner.pair.revoke": {
		params: BpBrowserOwnerPairRevokeParams,
		result: BpBrowserOwnerPairRevokeResult,
	},
	"browser.owner.settings": { params: BpBrowserOwnerSettingsParams, result: BpExtensionSettings },
	"servers.owner.list": { params: args({}), result: BpOwnerServersListResult },
	"servers.owner.probe": { params: BpOwnerServerProbeParams, result: BpOwnerServerProbeResult },
	"servers.owner.tools": { params: BpOwnerServerParams, result: BpOwnerServerToolsResult },
	"servers.owner.restart": { params: BpOwnerServerParams, result: BpOwnerServerRestartResult },
	"servers.owner.authBegin": { params: BpOwnerAuthBeginParams, result: BpOwnerAuthBeginResult },
	"servers.owner.authStatus": { params: BpOwnerAuthFlowParams, result: BpOwnerAuthStatusResult },
	"servers.owner.authCancel": { params: BpOwnerAuthFlowParams, result: args({}) },
	"servers.owner.signOut": { params: BpOwnerSignOutParams, result: BpOwnerSignOutResult },
	"skills.owner.install": { params: BpOwnerSkillInstallParams, result: BpOwnerSkillInstallResult },
	"skills.owner.bind": { params: BpOwnerSkillBindParams, result: args({}) },
	"skills.owner.list": { params: BpOwnerSkillListParams, result: BpOwnerSkillListResult },
	hello: { params: BpHelloParams, result: BpHelloResult },
	"catalog.view": { params: BpCatalogViewParams, result: BpCatalogViewResult },
	"catalog.search": { params: BpCatalogSearchParams, result: BpCatalogSearchResult },
	"catalog.card": { params: BpCatalogCardParams, result: BpCatalogCardResult },
	"catalog.summary": { params: BpCatalogSummaryParams, result: BpCatalogSummaryResult },
	"catalog.changes": { params: BpCatalogChangesParams, result: BpCatalogChangesResult },
	"skills.resolve": { params: BpSkillsResolveParams, result: BpSkillsResolveResult },
	"skills.read": { params: BpSkillsReadParams, result: BpSkillsReadResult },
	"skills.ensure": { params: BpSkillsEnsureParams, result: BpSkillsEnsureResult },
	"skills.draft": { params: BpSkillsDraftParams, result: BpSkillsDraftResult },
	"skills.submit": { params: BpSkillsSubmitParams, result: BpSkillsSubmitResult },
	"skills.find": { params: BpSkillsFindParams, result: BpSkillsFindResult },
	"skills.install": { params: BpSkillsInstallParams, result: BpSkillsInstallResult },
	"skills.unpin": { params: BpSkillsUnpinParams, result: BpSkillsUnpinResult },
	"servers.add": { params: BpServersAddParams, result: BpServersAddResult },
	"servers.remove": { params: BpServersRemoveParams, result: BpServersRemoveResult },
	"servers.auth": { params: BpServersAuthParams, result: BpServersAuthResult },
	"mcp.call": { params: BpMcpCallParams, result: BpMcpCallResult },
	"mcp.resume": { params: BpMcpResumeParams, result: BpMcpResumeResult },
	"mcp.elicitation.form": { params: BpMcpFormBinding, result: BpMcpFormDetails },
	"mcp.elicitation.secrets": { params: BpMcpSecretsParams, result: BpOwnerMcpSecretHandles },
	"mcp.answer": { params: BpMcpAnswerParams, result: BpMcpAnswerResult },
	"mcp.cancel": { params: BpMcpCancelParams, result: BpMcpCancelResult },
	"mcp.ack": { params: BpMcpAckParams, result: BpMcpAckResult },
	"mcp.resources.list": { params: BpMcpResourcesListParams, result: BpMcpResourcesListResult },
	"mcp.resources.read": { params: BpMcpResourcesReadParams, result: BpMcpResourcesReadResult },
	"mcp.prompts.list": { params: BpMcpPromptsListParams, result: BpMcpPromptsListResult },
	"mcp.prompts.get": { params: BpMcpPromptsGetParams, result: BpMcpPromptsGetResult },
	"mcp.complete": { params: BpMcpCompleteParams, result: BpMcpCompleteResult },
	"apps.request": { params: BpAppsRequestParams, result: BpAppsRequestResult },
	"web.search": { params: BpWebSearchParams, result: BpWebSearchResult },
	"web.fetch": { params: BpWebFetchParams, result: BpWebFetchResult },
	"web.structured": { params: BpWebStructuredParams, result: BpWebStructuredResult },
	"browser.run": { params: BpBrowserRunParams, result: BpBrowserRunResult },
	"browser.extract": { params: BpBrowserExtractParams, result: BpBrowserExtractResult },
	"browser.login": { params: BpBrowserLoginParams, result: BpBrowserLoginResult },
	"browser.code": { params: BpBrowserCodeParams, result: BpBrowserCodeResult },
	"browser.handoff": { params: BpBrowserHandoffParams, result: BpBrowserHandoffResult },
	"browser.sessions": { params: BpBrowserSessionsParams, result: BpBrowserSessionsResult },
	"browser.close": { params: BpBrowserCloseParams, result: BpBrowserCloseResult },
	"browser.call": { params: BpBrowserCallParams, result: BpBrowserCallResult },
	"browser.execute": { params: BpBrowserExecuteParams, result: BpBrowserExecuteResult },
	"browser.tabs": { params: BpBrowserTabsParams, result: BpBrowserTabsResult },
	"browser.status": { params: BpBrowserStatusParams, result: BpBrowserStatusResult },
	"browser.settings": { params: BpBrowserSettingsParams, result: BpBrowserSettingsResult },
	"browser.demonstrate": { params: BpBrowserDemonstrateParams, result: BpBrowserDemonstrateResult },
	"browser.pay": { params: BpBrowserPayParams, result: BpBrowserPayResult },
	"computer.status": { params: BpComputerStatusParams, result: BpComputerStatusResult },
	"computer.tools": { params: BpComputerToolsParams, result: BpComputerToolsResult },
	"computer.call": { params: BpComputerCallParams, result: BpComputerCallResult },
	"computer.reset": { params: BpComputerResetParams, result: BpComputerResetResult },
	"website.call": { params: BpWebsiteCallParams, result: BpWebsiteCallResult },
	"git.credential": { params: BpGitCredentialParams, result: BpGitCredentialResult },
	transcribe: { params: BpTranscribeParams, result: BpTranscribeResult },
	"precheck.run": { params: BpPrecheckRunParams, result: BpPrecheckRunResult },
} as const;

export type BrokerMethod = keyof typeof brokerMethods;
export const bpMethodNames = Object.freeze(Object.keys(brokerMethods) as BrokerMethod[]);

const bpCallPhases = {
	"skills.draft": "start",
	"skills.submit": "start",
	"skills.install": "start",
	"servers.add": "start",
	"servers.remove": "start",
	"servers.auth": "start",
	"mcp.call": "start",
	"mcp.resources.read": "start",
	"apps.request": "start",
	"web.search": "start",
	"web.fetch": "start",
	"web.structured": "start",
	"browser.run": "start",
	"browser.extract": "start",
	"browser.login": "start",
	"browser.code": "start",
	"browser.handoff": "start",
	"browser.close": "start",
	"browser.call": "start",
	"browser.execute": "start",
	"browser.tabs": "start",
	"browser.settings": "start",
	"browser.demonstrate": "start",
	"browser.pay": "start",
	"secrets.resolveAndFill": "start",
	"secrets.resolveForRemoteFill": "start",
	"computer.call": "start",
	"computer.reset": "start",
	"website.call": "start",
	"mcp.resume": "control",
	"mcp.answer": "control",
	"mcp.cancel": "control",
	"mcp.ack": "control",
} as const satisfies Partial<Record<BrokerMethod, "start" | "control">>;

type BpCallPhase = "start" | "control" | "none";

const bpSecretInlineOnlyMethods = new Set<BrokerMethod>([
	"secrets.resolveForRemoteFill",
	"secrets.resolveForCommand",
	"mcp.elicitation.secrets",
	"git.credential",
]);

interface BpMethodDescriptor {
	readonly name: BrokerMethod;
	readonly mutation: boolean;
	readonly callPhase: BpCallPhase;
	readonly secretInlineOnly: boolean;
	readonly sinceMinor: number;
	readonly params: Schema.Top;
	readonly result: Schema.Top;
}

function buildBpMethodTable(): Readonly<Record<BrokerMethod, BpMethodDescriptor>> {
	const table = {} as Record<BrokerMethod, BpMethodDescriptor>;
	for (const name of bpMethodNames) {
		const callPhase: BpCallPhase =
			name in bpCallPhases ? bpCallPhases[name as keyof typeof bpCallPhases] : "none";
		const mutation = callPhase !== "none" || name === "mcp.elicitation.secrets";
		const spec = brokerMethods[name];
		table[name] = Object.freeze({
			name,
			mutation,
			callPhase,
			secretInlineOnly: bpSecretInlineOnlyMethods.has(name),
			sinceMinor: 0,
			params: spec.params,
			result: spec.result,
		});
	}
	return Object.freeze(table);
}

export const bpMethodTable: Readonly<Record<BrokerMethod, BpMethodDescriptor>> =
	buildBpMethodTable();
