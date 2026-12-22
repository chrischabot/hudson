import * as Schema from "effect/Schema";
import { BpErrorClass, bpMethodTable } from "../bp.ts";
import { NonEmptyText, NonNegInt, ValidUrl } from "../fields.ts";
import { SecretHandleIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, Money, OptionalCardHint, ToolContent } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

function isValidDeviceCall(call: {
	readonly method: string;
	readonly threadId: string;
	readonly callId: string;
	readonly params: Readonly<Record<string, unknown>>;
}): boolean {
	if (call.params.threadId !== call.threadId) return false;
	if ("callId" in call.params && call.params.callId !== call.callId) return false;
	if (!Object.hasOwn(bpMethodTable, call.method)) return false;
	const descriptor = bpMethodTable[call.method as keyof typeof bpMethodTable];
	try {
		Schema.decodeUnknownSync(descriptor.params as Schema.Decoder<unknown, never>)(call.params);
		return true;
	} catch {
		return false;
	}
}

const SecretItems = Schema.Array(
	stored({
		handle: SecretHandleIdString,
		provider: Schema.Union([
			Schema.Literal("hudson_vault"),
			Schema.Literal("1password_desktop"),
			Schema.Literal("1password_service_account"),
			Schema.Literal("unknown"),
		]),
		vaultId: Schema.String,
		vaultName: Schema.String,
		itemId: Schema.String,
		title: Schema.String,
		category: Schema.Union([
			Schema.Literal("login"),
			Schema.Literal("credit_card"),
			Schema.Literal("identity"),
			Schema.Literal("api_credential"),
			Schema.Literal("password"),
			Schema.Literal("secure_note"),
			Schema.Literal("other"),
			Schema.Literal("unknown"),
		]),
		origins: Schema.Array(Schema.String),
		usernameHint: Schema.optionalKey(Schema.String),
		cardHint: OptionalCardHint,
		hasTotp: Schema.Boolean,
		fieldLabels: Schema.Array(Schema.String),
		tags: Schema.Array(Schema.String),
	}),
);

const PageFact = Schema.Union([
	stored({
		kind: Schema.Literal("checkout"),
		merchant: Schema.optionalKey(NonEmptyText),
		total: Schema.optionalKey(Money),
	}),
	stored({
		kind: Schema.Literal("compose"),
		channelKind: Schema.String,
		recipient: Schema.optionalKey(NonEmptyText),
	}),
]);

const DeviceCallOutcome = Schema.Union([
	stored({
		state: Schema.Literal("completed"),
		content: Schema.Array(
			Schema.Union([
				stored({ type: Schema.Literal("text"), text: Schema.String }),
				stored({ type: Schema.Literal("image"), blob: NonEmptyText, mediaType: NonEmptyText }),
				stored({
					type: Schema.Literal("resource_link"),
					uri: NonEmptyText,
					title: Schema.optionalKey(Schema.String),
				}),
			]),
		),
		structured: Schema.optionalKey(Schema.Json),
		details: Schema.optionalKey(Schema.Json),
		isError: Schema.Boolean,
		untrusted: Schema.Boolean,
		pageFact: Schema.optionalKey(PageFact),
		bodyBase64: Schema.optionalKey(Schema.String),
		bodyMediaType: Schema.optionalKey(NonEmptyText),
	}),
	stored({ state: Schema.Literal("failed"), errorClass: Schema.String, message: Schema.String }),
	stored({ state: Schema.Literal("unknown"), message: Schema.String }),
	stored({
		state: Schema.Literal("input_required"),
		round: NonNegInt,
		requestState: Schema.Union([Schema.String, stored({ blob: NonEmptyText })]),
		elicitation: Schema.Union([
			stored({ mode: Schema.Literal("form"), message: Schema.String, fields: Schema.Json }),
			stored({ mode: Schema.Literal("url"), message: Schema.String, url: ValidUrl }),
		]),
	}),
	stored({
		state: Schema.Literal("task_pending"),
		taskId: NonEmptyText,
		pollMs: IntAboveZero,
		ttlMs: IntAboveZero,
	}),
	stored({ state: Schema.Literal("backgrounded") }),
	stored({ state: Schema.Literal("cancelled") }),
]);

const DeviceCallLooseOutcome = Schema.Union([
	stored({
		state: Schema.Literal("completed"),
		content: Schema.Array(ToolContent),
		structured: Schema.optionalKey(Schema.Json),
		details: Schema.optionalKey(Schema.Json),
		isError: Schema.Boolean,
		untrusted: Schema.Boolean,
	}),
	stored({ state: Schema.Literal("failed"), errorClass: BpErrorClass, message: Schema.String }),
	stored({ state: Schema.Literal("unknown"), message: Schema.String }),
	stored({
		state: Schema.Literal("input_required"),
		round: NonNegInt,
		requestState: Schema.Union([Schema.String, stored({ blob: Schema.String })]),
		elicitation: Schema.Union([
			stored({ mode: Schema.Literal("form"), message: Schema.String, fields: Schema.Json }),
			stored({ mode: Schema.Literal("url"), message: Schema.String, url: Schema.String }),
		]),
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

const LoosePageFact = Schema.Union([
	stored({
		kind: Schema.Literal("checkout"),
		merchant: Schema.optionalKey(Schema.String),
		total: Schema.optionalKey(stored({ minor: Schema.Finite, currency: Schema.String })),
		paymentFormPresent: Schema.optionalKey(Schema.Boolean),
		zeroCostCommitment: Schema.optionalKey(Schema.Boolean),
	}),
	stored({
		kind: Schema.Literal("compose"),
		channelKind: Schema.Union([Schema.Literal("messenger"), Schema.Literal("email")]),
		recipient: Schema.optionalKey(Schema.String),
	}),
]);

export const deviceContracts = {
	"device.call": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			method: Schema.Literals([
				"computer.status",
				"computer.tools",
				"computer.call",
				"computer.reset",
				"browser.run",
				"browser.extract",
				"browser.login",
				"browser.code",
				"browser.handoff",
				"browser.sessions",
				"browser.close",
				"browser.call",
				"browser.execute",
				"browser.tabs",
				"browser.status",
				"browser.settings",
				"browser.demonstrate",
				"browser.pay",
				"secrets.list",
				"secrets.resolveAndFill",
				"secrets.resolveForRemoteFill",
			]),
			params: Schema.Record(Schema.String, Schema.Json),
			threadId: ThreadIdString,
			callId: NonEmptyText,
			deadlineMs: IntAboveZero,
		}).pipe(Schema.check(Schema.makeFilter((call) => isValidDeviceCall(call)))),
		result: Schema.Union([
			DeviceCallOutcome,
			stored({
				state: Schema.Literals(["not_installed", "launch_failed", "host_offline", "needs_grant"]),
				host: NonEmptyText,
				reason: Schema.String,
			}),
			stored({ state: Schema.Literal("restarted"), session: NonEmptyText }),
			stored({
				state: Schema.Literal("guard"),
				index: NonNegInt,
				fact: PageFact,
				previous: Schema.optionalKey(PageFact),
				partial: DeviceCallOutcome,
			}),
			stored({
				hosts: Schema.Array(
					stored({
						host: NonEmptyText,
						state: Schema.String,
						versions: Schema.optionalKey(Schema.Record(NonEmptyText, Schema.String)),
						surfaces: Schema.optionalKey(Schema.Array(NonEmptyText)),
						reason: Schema.optionalKey(Schema.String),
					}),
				),
			}),
			stored({
				host: NonEmptyText,
				tools: Schema.Array(
					stored({
						name: NonEmptyText,
						description: Schema.String,
						inputSchema: Schema.Record(Schema.String, Schema.Json),
					}),
				),
			}),
			stored({
				status: Schema.Union([
					Schema.Literal("resolved"),
					Schema.Literal("ambiguous"),
					Schema.Literal("passkey_required"),
					Schema.Literal("no_item"),
					Schema.Literal("no_code"),
					Schema.Literal("expired"),
					Schema.Literal("vault_locked"),
					Schema.Literal("auth_denied"),
					Schema.Literal("rate_limited"),
					Schema.Literal("origin_mismatch"),
				]),
				origin: Schema.optionalKey(ValidUrl),
				handle: Schema.optionalKey(SecretHandleIdString),
				hasTotp: Schema.optionalKey(Schema.Boolean),
				fields: Schema.optionalKey(
					Schema.Array(
						stored({
							role: Schema.String,
							value: Schema.String,
							selector: Schema.optionalKey(Schema.String),
						}),
					),
				),
				kind: Schema.optionalKey(Schema.Literal("passkey_required")),
				matches: Schema.optionalKey(SecretItems),
				retryAfterMs: Schema.optionalKey(NonNegInt),
				detail: Schema.optionalKey(Schema.String),
			}),
			stored({
				status: Schema.Union([
					Schema.Literal("filled"),
					Schema.Literal("ambiguous"),
					Schema.Literal("passkey_required"),
					Schema.Literal("no_item"),
					Schema.Literal("no_code"),
					Schema.Literal("expired"),
					Schema.Literal("vault_locked"),
					Schema.Literal("auth_denied"),
					Schema.Literal("rate_limited"),
					Schema.Literal("origin_mismatch"),
				]),
				filled: Schema.optionalKey(NonNegInt),
				roles: Schema.optionalKey(Schema.Array(Schema.String)),
				origin: Schema.optionalKey(ValidUrl),
				handle: Schema.optionalKey(SecretHandleIdString),
				hasTotp: Schema.optionalKey(Schema.Boolean),
				kind: Schema.optionalKey(Schema.Literal("passkey_required")),
				matches: Schema.optionalKey(SecretItems),
				retryAfterMs: Schema.optionalKey(NonNegInt),
				detail: Schema.optionalKey(Schema.String),
			}),
			stored({
				status: Schema.Union([
					Schema.Literal("filled"),
					Schema.Literal("ambiguous"),
					Schema.Literal("passkey_required"),
					Schema.Literal("no_item"),
					Schema.Literal("vault_locked"),
					Schema.Literal("auth_denied"),
					Schema.Literal("rate_limited"),
				]),
				filled: Schema.optionalKey(Schema.Literal(1)),
				origin: Schema.optionalKey(ValidUrl),
				handle: Schema.optionalKey(SecretHandleIdString),
				hasTotp: Schema.optionalKey(Schema.Boolean),
				kind: Schema.optionalKey(Schema.Literal("passkey_required")),
				matches: Schema.optionalKey(SecretItems),
				retryAfterMs: Schema.optionalKey(NonNegInt),
				detail: Schema.optionalKey(Schema.String),
			}),
			stored({
				status: Schema.Union([
					Schema.Literal("filled"),
					Schema.Literal("entered"),
					Schema.Literal("ambiguous"),
					Schema.Literal("no_code"),
					Schema.Literal("expired"),
					Schema.Literal("no_item"),
					Schema.Literal("vault_locked"),
					Schema.Literal("auth_denied"),
					Schema.Literal("rate_limited"),
				]),
				filled: Schema.optionalKey(Schema.Literal(1)),
				origin: Schema.optionalKey(ValidUrl),
				handle: Schema.optionalKey(SecretHandleIdString),
				matches: Schema.optionalKey(SecretItems),
				retryAfterMs: Schema.optionalKey(NonNegInt),
				detail: Schema.optionalKey(Schema.String),
			}),
			stored({ items: SecretItems }),
			stored({
				connected: Schema.Boolean,
				pairingState: Schema.optionalKey(Schema.String),
				nextStep: Schema.optionalKey(Schema.NullOr(Schema.String)),
				browsers: Schema.optionalKey(Schema.Array(Schema.Json)),
				tabs: Schema.Array(Schema.Json),
				extension: Schema.optionalKey(Schema.Json),
				relay: Schema.optionalKey(Schema.Json),
				leases: Schema.optionalKey(Schema.Array(Schema.Json)),
			}),
			stored({
				outcome: Schema.String,
				steps: Schema.Array(Schema.Json),
				summary: Schema.Array(Schema.String),
				tab: Schema.optionalKey(Schema.Union([NonNegInt, Schema.String])),
			}),
			Schema.Union([
				DeviceCallLooseOutcome,
				stored({
					state: Schema.Literal("restarted"),
					session: Schema.optionalKey(Schema.String),
					tab: Schema.optionalKey(Schema.Union([NonNegInt, Schema.String])),
				}),
				stored({
					state: Schema.Literal("guard"),
					fact: LoosePageFact,
					previous: Schema.optionalKey(LoosePageFact),
					resumeToken: Schema.optionalKey(Schema.String),
					screenshot: Schema.optionalKey(stored({ blob: Schema.String, mediaType: Schema.String })),
					partial: Schema.optionalKey(
						Schema.Union([
							DeviceCallLooseOutcome,
							stored({
								tab: Schema.optionalKey(Schema.Union([NonNegInt, Schema.String])),
								completedSteps: Schema.optionalKey(Schema.Array(stored({ tool: Schema.String }))),
								warnings: Schema.optionalKey(Schema.Array(Schema.String)),
								logs: Schema.optionalKey(Schema.Array(Schema.String)),
								session: Schema.optionalKey(Schema.String),
							}),
						]),
					),
					index: Schema.optionalKey(NonNegInt),
				}),
			]),
			stored({
				state: Schema.Literal("host_offline"),
				hostLabel: Schema.String,
				fallbackHint: Schema.optionalKey(Schema.String),
			}),
			stored({
				state: Schema.Literal("guard"),
				fact: PageFact,
				previous: Schema.optionalKey(PageFact),
				resumeToken: Schema.optionalKey(Schema.String),
				screenshot: Schema.optionalKey(stored({ blob: Schema.String, mediaType: Schema.String })),
				partial: Schema.optionalKey(Schema.Json),
				index: Schema.optionalKey(NonNegInt),
				bodyBase64: Schema.optionalKey(Schema.String),
				bodyMediaType: Schema.optionalKey(NonEmptyText),
			}),
			stored({ status: Schema.String }),
			stored({ liveView: NonEmptyText }),
			stored({ changed: Schema.String }),
			stored({
				sessions: Schema.Array(
					stored({
						session: NonEmptyText,
						profile: NonEmptyText,
						url: Schema.optionalKey(ValidUrl),
						startedAt: NonNegInt,
					}),
				),
			}),
			args({}),
		]),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
