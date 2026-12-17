import * as Schema from "effect/Schema";
import {
	CurrencyCode,
	DecimalCounter,
	Hex64,
	IsoDateTime,
	NonEmptyText,
	NonNegInt,
	SettingSlug,
	Sha256Hex,
} from "../fields.ts";
import {
	InteractionIdString,
	OwnerRuleIdString,
	PreauthorisationIdString,
	ProjectIdString,
	SecretHandleIdString,
	StaffIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	ChannelPlatform,
	IntAboveZero,
	Money,
	RuleExceptions,
	RuleScope,
	UnitInterval,
} from "../shapes.ts";
import { AccessSetting, OptionalStoredAccessGrant, type RpMethodContract } from "./internal.ts";

const CardSource = Schema.Union([
	stored({ kind: Schema.Literal("card"), interaction: InteractionIdString }),
	stored({ kind: Schema.Literal("settings") }),
	stored({ entry: Schema.String, thread: ThreadIdString, kind: Schema.Literal("owner_entry") }),
	stored({
		kind: Schema.Literal("hire_notice"),
		projectId: ProjectIdString,
		staffId: StaffIdString,
		noticeId: NonEmptyText,
	}),
]);

const PreauthorisationRecord = Schema.Union([
	stored({
		id: PreauthorisationIdString,
		scope: RuleScope,
		statement: Schema.String,
		source: CardSource,
		expiresAt: Schema.optionalKey(IsoDateTime),
		createdAt: IsoDateTime,
		kind: Schema.Literal("spend"),
		merchants: Schema.optionalKey(Schema.Array(Schema.String)),
		perAction: Schema.optionalKey(Money),
		total: Schema.optionalKey(
			stored({
				minor: NonNegInt,
				currency: CurrencyCode,
				per: Schema.Literals(["day", "week", "month", "ever"]),
			}),
		),
	}),
	stored({
		id: PreauthorisationIdString,
		scope: RuleScope,
		statement: Schema.String,
		source: CardSource,
		expiresAt: Schema.optionalKey(IsoDateTime),
		createdAt: IsoDateTime,
		kind: Schema.Literal("send"),
		channel: Schema.optionalKey(Schema.String),
		recipients: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
	stored({
		id: PreauthorisationIdString,
		scope: RuleScope,
		statement: Schema.String,
		source: CardSource,
		expiresAt: Schema.optionalKey(IsoDateTime),
		createdAt: IsoDateTime,
		kind: Schema.Literal("action"),
		pattern: Schema.optionalKey(Schema.String),
	}),
]);

const StoredOwnerRule = stored({
	statement: Schema.String.pipe(Schema.check(Schema.isMaxLength(400))),
	scope: RuleScope,
	match: stored({
		tools: Schema.optionalKey(Schema.Array(Schema.String)),
		destinations: Schema.optionalKey(Schema.Array(Schema.String)),
		classes: Schema.optionalKey(
			Schema.Array(Schema.Literals(["A1", "A2", "B", "C1", "C2", "D", "E", "F"])),
		),
		amountOver: Schema.optionalKey(Money),
	}),
	effect: Schema.Literals(["notify", "ask", "deny"]),
	except: RuleExceptions,
	id: OwnerRuleIdString,
	source: Schema.optionalKey(stored({ entry: Schema.String, thread: ThreadIdString })),
	createdAt: IsoDateTime,
});

export const policyContracts = {
	"policy.progress.run": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			conversation: IntAboveZero,
			task: IntAboveZero,
			startedAt: NonNegInt,
			endedAt: NonNegInt,
			evidence: Schema.optionalKey(
				Schema.Union([
					stored({ kind: Schema.Literal("owner_input"), entry: IntAboveZero }),
					stored({ kind: Schema.Literal("interaction_answered"), entry: IntAboveZero }),
					stored({
						kind: Schema.Literal("workspace_checkpoint"),
						entry: IntAboveZero,
						at: NonNegInt,
						previousTree: Schema.String.pipe(
							Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
						),
						tree: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
					}),
				]),
			),
			requestId: UuidV7,
		}),
		result: stored({
			status: Schema.Literal("recorded"),
			runId: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
		}),
	},
	"policy.guard.history": {
		kind: "request",
		mutation: false,
		params: args({ from: NonNegInt, to: NonNegInt }),
		result: stored({ threadId: ThreadIdString }),
	},
	"policy.snapshot.get": {
		kind: "request",
		mutation: false,
		params: Schema.Union([
			stored({ threadId: ThreadIdString, conversationId: IntAboveZero, runStart: IntAboveZero }),
			stored({
				threadId: ThreadIdString,
				conversationId: Schema.optionalKey(Schema.Never),
				runStart: Schema.optionalKey(Schema.Never),
			}),
		]),
		result: stored({
			hasRunOverrides: Schema.Boolean,
			organisationLimits: Schema.optionalKey(
				stored({
					headcount: Schema.optionalKey(NonNegInt),
					hiring: Schema.optionalKey(Schema.Literal("ask")),
					setupPlanReviewMinutes: Schema.optionalKey(NonNegInt),
					projectCreation: Schema.optionalKey(Schema.Literal("ask")),
				}),
			),
			rev: NonNegInt,
			agent: stored({
				codemode: Schema.optionalKey(stored({ enabled: Schema.Boolean })),
				id: Schema.String,
				kind: Schema.Literals([
					"thread",
					"staff",
					"manager",
					"chief",
					"errand",
					"helper",
					"utility",
				]),
				thread: Schema.optionalKey(ThreadIdString),
				project: Schema.optionalKey(ProjectIdString),
				role: Schema.optionalKey(Schema.String),
			}),
			rules: Schema.Array(StoredOwnerRule),
			preauths: Schema.Array(PreauthorisationRecord),
			guard: stored({
				thresholds: stored({
					asked: UnitInterval,
					scopeFit: UnitInterval,
					regret: UnitInterval,
					messageRegret: UnitInterval,
					asWritten: UnitInterval,
				}),
				lexicon: Schema.Array(Schema.String),
				ownerAddresses: Schema.Array(Schema.String),
				localGroups: Schema.Boolean,
			}),
			access: stored({
				setting: AccessSetting,
				selfChange: Schema.Literals(["allow", "fixed"]),
				absent: Schema.Array(Schema.Literals(["browser_signed_in", "computer", "personal_stores"])),
			}),
			sandbox: Schema.NullOr(stored({})),
			attached: Schema.Boolean,
		}),
	},
	"policy.snapshot.changed": {
		kind: "notification",
		mutation: false,
		params: stored({ rev: NonNegInt }),
	},
	"policy.record": {
		kind: "notification",
		mutation: false,
		params: stored({
			threadId: ThreadIdString,
			records: Schema.Array(
				stored({
					entry: Schema.String.pipe(
						Schema.check(
							Schema.isPattern(/^[1-9]\d*$/u),
							Schema.makeFilter((entry) => Number.isSafeInteger(Number(entry))),
						),
					),
					cause: Schema.optionalKey(
						stored({
							originClass: Schema.String,
							originPrincipal: Schema.optionalKey(Schema.String),
						}),
					),
					matches: Schema.optionalKey(Schema.Array(Schema.String)),
					agent: Schema.optionalKey(Schema.String),
					project: Schema.optionalKey(ProjectIdString),
					conversation: Schema.optionalKey(
						Schema.String.pipe(
							Schema.check(
								Schema.isPattern(/^[1-9]\d*$/u),
								Schema.makeFilter((entry) => Number.isSafeInteger(Number(entry))),
							),
						),
					),
					run: Schema.optionalKey(
						Schema.String.pipe(
							Schema.check(
								Schema.isPattern(/^[1-9]\d*$/u),
								Schema.makeFilter((entry) => Number.isSafeInteger(Number(entry))),
							),
						),
					),
					effectKey: Schema.optionalKey(Schema.String),
					tool: Schema.String,
					class: Schema.optionalKey(Schema.Literals(["A1", "A2", "B", "C1", "C2", "D", "E", "F"])),
					unclassified: Schema.optionalKey(Schema.Boolean),
					descriptor: Schema.optionalKey(
						stored({
							class: Schema.Literals(["A1", "A2", "B", "C1", "C2", "D", "E", "F"]),
							audience: Schema.Literals(["self", "project", "named", "public"]),
							reversible: Schema.Literals(["yes", "with_effort", "no"]),
							principal: Schema.Literals(["owner", "agent_identity"]),
							destination: Schema.optionalKey(Schema.String),
							amount: Schema.optionalKey(
								stored({ minor: NonNegInt, currency: CurrencyCode, known: Schema.Boolean }),
							),
							route: Schema.NullOr(
								Schema.Literals([
									"shell",
									"fetch",
									"search",
									"browser",
									"computer",
									"connector",
									"mcp_local",
									"mcp_remote",
									"channel",
									"email",
									"inference",
									"hub",
									"updater",
									"errand",
								]),
							),
							payload: Schema.optionalKey(
								Schema.Array(stored({ name: Schema.String, sha256: Hex64, bytes: NonNegInt })),
							),
							count: Schema.optionalKey(NonNegInt),
							contact: Schema.optionalKey(
								stored({
									platform: Schema.String,
									recipient: Schema.String,
									known: Schema.Boolean,
									since: Schema.optionalKey(NonNegInt),
									evidence: Schema.Literals(["gateway_conversation", "platform_history", "none"]),
								}),
							),
							channelKind: Schema.optionalKey(
								Schema.Literals(["owner", "workplace", "messenger", "email", "public"]),
							),
						}),
					),
					argsDigest: Schema.String,
					preview: stored({
						title: Schema.String,
						fields: Schema.Array(
							stored({
								label: Schema.String,
								value: Schema.String,
								source: Schema.optionalKey(Schema.String),
							}),
						),
						payload: Schema.optionalKey(
							stored({
								kind: Schema.Literals(["text", "diff", "command", "script"]),
								body: Schema.String,
								truncated: Schema.Boolean,
							}),
						),
					}),
					outcome: Schema.Literals([
						"done",
						"failed",
						"unknown",
						"never",
						"denied_by_rule",
						"held",
						"approved",
						"declined",
					]),
					rule: Schema.optionalKey(OwnerRuleIdString),
					guardAnswer: Schema.optionalKey(
						stored({
							interaction: InteractionIdString,
							answer: Schema.Literals(["allow", "pre-authorise", "deny", "lapsed"]),
							source: Schema.Literals(["money", "message", "judge", "unjudged", "owner_rule"]),
							by: Schema.String,
							via: Schema.String,
							at: NonNegInt,
						}),
					),
					guard: Schema.optionalKey(
						stored({
							pattern: Schema.String,
							path: Schema.Literals(["preauth", "rule", "judge", "unjudged"]),
							preauth: Schema.optionalKey(PreauthorisationIdString),
							verdict: Schema.optionalKey(
								stored({
									asked: UnitInterval,
									scopeFit: UnitInterval,
									regret: Schema.Finite.pipe(
										Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(3)),
									),
									messageRegret: Schema.optionalKey(UnitInterval),
									asWritten: Schema.optionalKey(UnitInterval),
									ms: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
								}),
							),
						}),
					),
					secrets: Schema.optionalKey(Schema.Array(SecretHandleIdString)),
					receipt: Schema.optionalKey(
						stored({ digest: Schema.String, amount: Schema.optionalKey(Money) }),
					),
					hookError: Schema.optionalKey(Schema.String),
				}),
			).pipe(Schema.check(Schema.isMaxLength(500))),
		}),
	},
	"policy.settlement.apply": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			id: NonEmptyText,
			target: ThreadIdString,
			channel: Schema.Literal("policy.settlement"),
			body: Schema.Json,
		}),
		result: stored({
			effectKey: NonEmptyText,
			thread: ThreadIdString,
			conversation: IntAboveZero,
			task: IntAboveZero,
			state: Schema.String,
			at: IsoDateTime,
			receiptDigest: Schema.optionalKey(Schema.String),
		}),
	},
	"policy.access.set": {
		kind: "request",
		mutation: true,
		params: Schema.Union([
			stored({
				threadId: ThreadIdString,
				conversationId: IntAboveZero,
				scope: Schema.Literals(["run", "thread", "command"]),
				commandRevision: Schema.optionalKey(NonNegInt),
				commandDigest: Schema.optionalKey(Sha256Hex),
				reason: Schema.String,
				effectKey: Schema.optionalKey(NonEmptyText),
				runStart: Schema.optionalKey(IntAboveZero),
				setting: AccessSetting,
				proposal: Schema.optionalKey(Schema.Never),
				requestId: UuidV7,
			}),
			stored({
				threadId: ThreadIdString,
				conversationId: IntAboveZero,
				scope: Schema.Literals(["run", "thread", "command"]),
				commandRevision: Schema.optionalKey(NonNegInt),
				commandDigest: Schema.optionalKey(Sha256Hex),
				reason: Schema.String,
				effectKey: NonEmptyText,
				runStart: Schema.optionalKey(IntAboveZero),
				setting: Schema.optionalKey(AccessSetting),
				proposal: stored({
					profile: Schema.optionalKey(SettingSlug),
					level: Schema.optionalKey(Schema.Literals(["sealed", "workspace", "desktop", "full"])),
					add: OptionalStoredAccessGrant,
				}).pipe(
					Schema.check(
						Schema.makeFilter(
							({ level, add }) =>
								level !== undefined ||
								Boolean(add?.roots?.length || add?.domains?.length || add?.desktop?.length),
						),
					),
				),
				requestId: UuidV7,
			}),
		]).pipe(
			Schema.check(
				Schema.makeFilter(
					({ scope, effectKey, runStart, proposal, commandDigest, commandRevision }) =>
						scope === "command"
							? proposal !== undefined &&
								effectKey !== undefined &&
								commandDigest !== undefined &&
								commandRevision !== undefined
							: scope === "thread"
								? runStart === undefined
								: (effectKey === undefined) === (runStart === undefined),
				),
			),
		),
		result: Schema.Union([
			stored({
				applied: Schema.Literal(true),
				setting: AccessSetting,
				command: Schema.optionalKey(stored({ rev: NonNegInt, sandbox: Schema.NullOr(stored({})) })),
			}),
			stored({ applied: Schema.Literal(false), code: Schema.Literal("access_fixed") }),
		]),
	},
	"policy.rules.evidence": {
		kind: "request",
		mutation: false,
		params: args({
			conversationId: IntAboveZero,
			taskId: IntAboveZero,
			runStart: IntAboveZero,
			effectKey: NonEmptyText,
			sourceEntry: Schema.optionalKey(IntAboveZero),
		}),
		result: Schema.Union([
			stored({ active: Schema.Literal(false) }),
			stored({
				active: Schema.Literal(true),
				ownerStarted: Schema.Boolean,
				sourceEntry: Schema.optionalKey(IntAboveZero),
				at: NonNegInt,
				argumentsDigest: Schema.String.pipe(
					Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u)),
				),
			}),
		]),
	},
	"policy.rules.set": {
		kind: "request",
		mutation: true,
		params: args({
			threadId: ThreadIdString,
			conversationId: Schema.optionalKey(IntAboveZero),
			runStart: Schema.optionalKey(IntAboveZero),
			taskId: Schema.optionalKey(IntAboveZero),
			effectKey: Schema.optionalKey(NonEmptyText),
			rule: Schema.optionalKey(StoredOwnerRule),
			proposal: Schema.optionalKey(
				stored({
					statement: Schema.String.pipe(Schema.check(Schema.isMaxLength(400))),
					scope: RuleScope,
					match: stored({
						tools: Schema.optionalKey(Schema.Array(Schema.String)),
						destinations: Schema.optionalKey(Schema.Array(Schema.String)),
						classes: Schema.optionalKey(
							Schema.Array(Schema.Literals(["A1", "A2", "B", "C1", "C2", "D", "E", "F"])),
						),
						amountOver: Schema.optionalKey(Money),
					}),
					effect: Schema.Literals(["notify", "ask", "deny"]),
					except: RuleExceptions,
					id: Schema.optionalKey(OwnerRuleIdString),
				}),
			),
			removeId: Schema.optionalKey(OwnerRuleIdString),
			sourceEntry: Schema.optionalKey(Schema.String),
			requestId: UuidV7,
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					({ rule, proposal, removeId }) =>
						[rule, proposal, removeId].filter((value) => value !== undefined).length === 1,
				),
			),
		),
		result: Schema.Union([
			stored({ applied: Schema.Literal(true), rev: NonNegInt }),
			stored({ applied: Schema.Literal(false), code: Schema.Literal("owner_only") }),
		]),
	},
	"policy.preauth.card.evidence": {
		kind: "request",
		mutation: false,
		params: args({ threadId: ThreadIdString, confirmation: InteractionIdString }),
		result: Schema.Union([
			stored({ approved: Schema.Literal(false) }),
			stored({
				approved: Schema.Literal(true),
				preauth: PreauthorisationRecord,
				by: NonEmptyText,
				via: Schema.Union([Schema.Literal("device"), ChannelPlatform]),
				at: NonNegInt,
				answerId: NonEmptyText,
				revision: Schema.Int.pipe(
					Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isGreaterThan(0)),
				),
			}),
		]),
	},
	"policy.preauth.card.apply": {
		kind: "request",
		mutation: true,
		params: args({
			threadId: ThreadIdString,
			confirmation: InteractionIdString,
			requestId: UuidV7,
		}),
		result: stored({ rev: NonNegInt }),
	},
	"policy.preauth.evidence": {
		kind: "request",
		mutation: false,
		params: args({
			threadId: ThreadIdString,
			conversationId: IntAboveZero,
			taskId: IntAboveZero,
			runStart: IntAboveZero,
			effectKey: NonEmptyText,
			sourceEntry: IntAboveZero,
		}),
		result: Schema.Union([
			stored({ explicit: Schema.Literal(false) }),
			stored({
				explicit: Schema.Literal(true),
				proposal: Schema.Union([
					stored({
						scope: RuleScope,
						sourceEntry: DecimalCounter,
						expiresAt: Schema.optionalKey(IsoDateTime),
						kind: Schema.Literal("spend"),
						merchants: Schema.optionalKey(Schema.Array(Schema.String)),
						perAction: Schema.optionalKey(Money),
						total: Schema.optionalKey(
							stored({
								minor: NonNegInt,
								currency: CurrencyCode,
								per: Schema.Literals(["day", "week", "month", "ever"]),
							}),
						),
					}),
					stored({
						scope: RuleScope,
						sourceEntry: DecimalCounter,
						expiresAt: Schema.optionalKey(IsoDateTime),
						kind: Schema.Literal("send"),
						channel: Schema.optionalKey(Schema.String),
						recipients: Schema.optionalKey(Schema.Array(Schema.String)),
					}),
					stored({
						scope: RuleScope,
						sourceEntry: DecimalCounter,
						expiresAt: Schema.optionalKey(IsoDateTime),
						kind: Schema.Literal("action"),
						pattern: Schema.optionalKey(Schema.String),
					}),
				]),
				statement: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
				at: NonNegInt,
			}),
		]),
	},
	"policy.preauth.set": {
		kind: "request",
		mutation: true,
		params: Schema.Union([
			args({
				threadId: ThreadIdString,
				conversationId: IntAboveZero,
				taskId: IntAboveZero,
				runStart: IntAboveZero,
				effectKey: NonEmptyText,
				sourceEntry: IntAboveZero,
				requestId: UuidV7,
			}),
			args({
				threadId: ThreadIdString,
				preauth: Schema.optionalKey(PreauthorisationRecord),
				removeId: Schema.optionalKey(PreauthorisationIdString),
				sourceEntry: Schema.optionalKey(Schema.String),
				verdict: Schema.optionalKey(UnitInterval),
				requestId: UuidV7,
			}).pipe(
				Schema.check(
					Schema.makeFilter(
						({ preauth: next, removeId }) => (next === undefined) !== (removeId === undefined),
					),
				),
			),
		]),
		result: Schema.Union([
			stored({ applied: Schema.Literal(true), rev: NonNegInt }),
			stored({ applied: Schema.Literal(false), code: Schema.Literal("owner_only") }),
		]),
	},
	"policy.spend.evidence": {
		kind: "request",
		mutation: false,
		params: args({ confirmation: InteractionIdString, effectKey: NonEmptyText }),
		result: Schema.Union([
			stored({ approved: Schema.Literal(false) }),
			stored({
				approved: Schema.Literal(true),
				terms: stored({
					merchant: Schema.optionalKey(Schema.String),
					what: Schema.optionalKey(Schema.String),
					amount: Schema.optionalKey(Money),
					instrument: Schema.optionalKey(Schema.String),
				}),
			}),
		]),
	},
	"policy.spend.authorise": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			effectKey: NonEmptyText,
			merchant: Schema.optionalKey(Schema.String),
			what: Schema.optionalKey(Schema.String),
			amount: Schema.optionalKey(Money),
			instrument: Schema.optionalKey(Schema.String),
			confirmation: Schema.optionalKey(InteractionIdString),
			requestId: UuidV7,
		}),
		result: Schema.Union([
			stored({ covered: Schema.Union([PreauthorisationIdString, InteractionIdString]) }),
			stored({
				confirm: Schema.Literal(true),
				offer: Schema.optionalKey(PreauthorisationRecord),
				budgetPaused: Schema.optionalKey(Schema.Literal(true)),
				budgetMessage: Schema.optionalKey(Schema.String),
			}),
		]),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
