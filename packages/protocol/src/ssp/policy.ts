import * as Schema from "effect/Schema";
import {
	CurrencyCode,
	IsoDateTime,
	NameSlug,
	NonEmptyText,
	NonNegInt,
	SettingSlug,
} from "../fields.ts";
import {
	AccountIdString,
	HostIdString,
	InteractionIdString,
	OwnerRuleIdString,
	PreauthorisationIdString,
	ProjectIdString,
	StaffIdString,
	StopBudgetIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	Money,
	OptionalAccessGrant,
	RuleExceptions,
	RuleScope,
	ThreadParams,
	UnitInterval,
	WorkKind,
} from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const PreauthorisationEntry = stored({
	id: PreauthorisationIdString,
	kind: Schema.String,
	scope: RuleScope,
	merchants: Schema.optionalKey(Schema.Array(Schema.String)),
	perAction: Schema.optionalKey(Money),
	total: Schema.optionalKey(
		stored({ minor: NonNegInt, currency: CurrencyCode, per: Schema.String }),
	),
	channel: Schema.optionalKey(Schema.String),
	recipients: Schema.optionalKey(Schema.Array(Schema.String)),
	pattern: Schema.optionalKey(Schema.String),
	statement: Schema.String,
	source: Schema.Union([
		stored({ kind: Schema.Literal("card"), interaction: InteractionIdString }),
		stored({
			kind: Schema.Literal("hire_notice"),
			projectId: ProjectIdString,
			staffId: StaffIdString,
			noticeId: NonEmptyText,
		}),
		stored({ kind: Schema.Literal("settings") }),
		stored({ kind: Schema.Literal("owner_entry"), entry: Schema.String, thread: ThreadIdString }),
	]),
	expiresAt: Schema.optionalKey(IsoDateTime),
	createdAt: IsoDateTime,
});

const OwnerRule = stored({
	id: OwnerRuleIdString,
	statement: Schema.String.pipe(Schema.check(Schema.isMaxLength(400))),
	scope: RuleScope,
	match: stored({
		classes: Schema.optionalKey(Schema.Array(Schema.String)),
		tools: Schema.optionalKey(Schema.Array(Schema.String)),
		destinations: Schema.optionalKey(Schema.Array(Schema.String)),
		amountOver: Schema.optionalKey(Money),
	}),
	effect: Schema.String,
	except: RuleExceptions,
	source: Schema.optionalKey(stored({ entry: Schema.String, thread: ThreadIdString })),
	createdAt: IsoDateTime,
});

const AccountSettings = stored({
	v: Schema.Literal(1),
	account: Schema.Union([AccountIdString, Schema.Literal("local")]),
	rev: NonNegInt,
	at: IsoDateTime,
	modelPreferences: Schema.optionalKey(
		stored({
			revision: NonNegInt,
			classes: stored({
				standard: Schema.optionalKey(Schema.Array(NonEmptyText)),
				deep: Schema.optionalKey(Schema.Array(NonEmptyText)),
				utility: Schema.optionalKey(Schema.Array(NonEmptyText)),
			}),
		}),
	),
	rules: Schema.Array(OwnerRule),
	preauths: Schema.Array(PreauthorisationEntry),
	caps: Schema.Array(
		stored({
			id: StopBudgetIdString,
			scope: stored({ kind: Schema.String, ref: Schema.optionalKey(Schema.String) }),
			unit: Schema.String,
			window: Schema.String,
			currency: Schema.optionalKey(CurrencyCode),
			action: Schema.String,
			limit: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
		}),
	),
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
	}),
	accountHalt: Schema.optionalKey(
		stored({ set: Schema.Boolean, reason: Schema.optionalKey(Schema.String), at: IsoDateTime }),
	),
});

const MemoryScope = Schema.Union([
	args({ kind: Schema.Literal("thread"), thread: ThreadIdString }),
	args({ kind: Schema.Literal("project"), project: ProjectIdString }),
	args({ kind: Schema.Literal("role"), project: ProjectIdString, role: NameSlug }),
	args({
		kind: Schema.Literal("host"),
		host: HostIdString,
		workKind: Schema.optionalKey(WorkKind),
	}),
	args({ kind: Schema.Literal("account"), workKind: WorkKind }),
]);

const AccessSettingView = stored({
	profile: Schema.optionalKey(SettingSlug),
	level: Schema.String,
	add: Schema.optionalKey(
		stored({
			roots: Schema.optionalKey(
				Schema.Array(stored({ path: Schema.String, access: Schema.String })),
			),
			domains: Schema.optionalKey(Schema.Array(Schema.String)),
			desktop: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
});

export const policyContracts = {
	"policy.settings.get": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ settings: Schema.NullOr(AccountSettings) }),
	},
	"policy.settings.put": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ settings: AccountSettings }),
		result: stored({ rev: NonNegInt }),
	},
	"rules.list": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Schema.optionalKey(RuleScope) }),
		result: stored({
			rules: Schema.Array(OwnerRule),
			rev: NonNegInt,
			effectCosts: Schema.optionalKey(
				stored({ notify: Schema.String, ask: Schema.String, deny: Schema.String }),
			),
		}),
	},
	"rules.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ rule: OwnerRule }),
		result: stored({ rev: NonNegInt }),
	},
	"rules.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ id: OwnerRuleIdString }),
		result: stored({ rev: NonNegInt }),
	},
	"preauth.list": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Schema.optionalKey(RuleScope) }),
		result: stored({
			preauths: Schema.Array(PreauthorisationEntry),
			rev: NonNegInt,
			usage: Schema.optionalKey(
				Schema.Array(
					stored({
						preauthId: PreauthorisationIdString,
						usedMinor: NonNegInt,
						currency: CurrencyCode,
						window: Schema.String,
						startsAt: IsoDateTime,
						endsAt: Schema.optionalKey(IsoDateTime),
					}),
				),
			),
		}),
	},
	"preauth.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({ preauth: PreauthorisationEntry }),
			args({
				hireNotice: args({
					projectId: ProjectIdString,
					staffId: StaffIdString,
					noticeId: NonEmptyText,
					indices: Schema.optionalKey(Schema.Array(NonNegInt)),
				}),
			}),
		]),
		result: stored({ rev: NonNegInt }),
	},
	"preauth.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ id: PreauthorisationIdString }),
		result: stored({ rev: NonNegInt }),
	},
	"preauth.hireNotices": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			notices: Schema.Array(
				stored({
					projectId: ProjectIdString,
					staffId: StaffIdString,
					noticeId: NonEmptyText,
					roleId: NonEmptyText,
					requests: Schema.Array(stored({ kind: NonEmptyText, statement: NonEmptyText })),
					authorised: Schema.Boolean,
				}),
			),
		}),
	},
	"caps.list": {
		mutation: false,
		replay: "safe",
		params: args({
			scope: Schema.optionalKey(
				stored({ kind: Schema.String, ref: Schema.optionalKey(Schema.String) }),
			),
		}),
		result: stored({
			caps: Schema.Array(
				stored({
					id: StopBudgetIdString,
					scope: stored({ kind: Schema.String, ref: Schema.optionalKey(Schema.String) }),
					unit: Schema.String,
					window: Schema.String,
					currency: Schema.optionalKey(CurrencyCode),
					action: Schema.String,
					limit: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
				}),
			),
			rev: NonNegInt,
		}),
	},
	"caps.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({
				id: StopBudgetIdString,
				scope: stored({ kind: Schema.String, ref: Schema.optionalKey(Schema.String) }),
				unit: Schema.String,
				window: Schema.String,
				currency: Schema.optionalKey(CurrencyCode),
				action: Schema.String,
				limit: Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
			}),
			args({
				scope: stored({ kind: Schema.String, ref: Schema.optionalKey(Schema.String) }),
				unit: Schema.String,
				window: Schema.String,
				currency: Schema.optionalKey(CurrencyCode),
				action: Schema.String,
				limit: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
			}),
		]),
		result: stored({ rev: NonNegInt, id: Schema.optionalKey(StopBudgetIdString) }),
	},
	"access.get": {
		mutation: false,
		replay: "safe",
		params: Schema.Union([ThreadParams, args({ scope: MemoryScope })]),
		result: stored({
			setting: AccessSettingView,
			absent: Schema.optionalKey(Schema.Union([Schema.Array(Schema.String), Schema.Literal(true)])),
			selfChange: Schema.optionalKey(Schema.String),
			default: Schema.optionalKey(Schema.String),
		}),
	},
	"access.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({
				threadId: ThreadIdString,
				setting: AccessSettingView,
				reason: Schema.optionalKey(Schema.String),
			}),
			args({
				scope: MemoryScope,
				reason: Schema.optionalKey(Schema.String),
				setting: args({
					profile: Schema.optionalKey(SettingSlug),
					level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
					add: OptionalAccessGrant,
				}),
			}),
			args({
				scope: MemoryScope,
				reason: Schema.optionalKey(Schema.String),
				default: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
			}),
			args({
				scope: MemoryScope,
				reason: Schema.optionalKey(Schema.String),
				selfChange: Schema.Literals(["allow", "fixed"]),
			}),
		]),
		result: stored({
			setting: AccessSettingView,
			absent: Schema.optionalKey(Schema.Union([Schema.Array(Schema.String), Schema.Literal(true)])),
			selfChange: Schema.optionalKey(Schema.String),
			default: Schema.optionalKey(Schema.String),
		}),
	},
	"control.stop": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadParams,
		result: stored({
			applied: Schema.Boolean,
			rev: Schema.optionalKey(NonNegInt),
			runId: Schema.optionalKey(NonEmptyText),
			effects: Schema.optionalKey(
				Schema.Array(
					stored({
						seq: NonNegInt,
						entry: Schema.optionalKey(Schema.String),
						tool: Schema.String,
						preview: Schema.String,
						outcome: Schema.String,
						undo: Schema.optionalKey(stored({ label: Schema.String, recordId: NonEmptyText })),
					}),
				),
			),
		}),
	},
	"control.undo": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, runId: NonEmptyText, recordId: NonEmptyText }),
		result: stored({ applied: Schema.Boolean }),
	},
	"control.pause": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Schema.Literals(["thread", "staff", "agent", "project", "host", "account"]),
			target: Schema.String,
			reason: Schema.optionalKey(Schema.String),
		}),
		result: stored({ applied: Schema.Boolean }),
	},
	"control.resume": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Schema.Union([
				Schema.Literals(["thread", "staff", "agent", "project", "host", "account"]),
				Schema.Literal("parked"),
			]),
			target: Schema.String,
		}),
		result: stored({ applied: Schema.Boolean }),
	},
	"control.halt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Schema.Literals(["host", "account"]), set: Schema.Boolean }),
		result: Schema.Union([
			stored({ applied: Schema.Boolean }),
			stored({
				requestId: UuidV7,
				set: Schema.Boolean,
				settingsRev: NonNegInt,
				settings: AccountSettings,
			}),
		]),
	},
	"guard.stats": {
		mutation: false,
		replay: "safe",
		params: args({
			from: Schema.optionalKey(IsoDateTime),
			to: Schema.optionalKey(IsoDateTime),
			scope: Schema.optionalKey(RuleScope),
		}),
		result: Schema.Union([
			stored({
				historyVersion: Schema.Literal(1),
				counters: Schema.optionalKey(
					stored({
						toolCalls: NonNegInt,
						matched: Schema.Record(Schema.String, NonNegInt),
						judged: Schema.Record(Schema.String, NonNegInt),
						confirmations: Schema.Record(Schema.String, NonNegInt),
						answers: Schema.Record(Schema.String, NonNegInt),
					}),
				),
				unmeasuredThreads: Schema.optionalKey(NonNegInt),
				unclassifiedApprovals: Schema.optionalKey(NonNegInt),
				confirmations: Schema.Array(
					stored({
						id: InteractionIdString,
						threadId: ThreadIdString,
						at: NonNegInt,
						title: Schema.String,
						reason: Schema.String,
						source: Schema.String,
						status: Schema.String,
						outcome: Schema.optionalKey(Schema.String),
						answeredAt: Schema.optionalKey(NonNegInt),
						answeredBy: Schema.optionalKey(Schema.String),
						surface: Schema.optionalKey(Schema.String),
					}),
				),
				refusals: Schema.Array(
					stored({
						id: Schema.String,
						threadId: ThreadIdString,
						at: NonNegInt,
						title: Schema.String,
						reason: Schema.String,
						pattern: Schema.String,
						source: Schema.Literal("never"),
					}),
				),
				suggestions: Schema.Array(
					stored({
						count: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(2))),
						preauth: PreauthorisationEntry,
					}),
				),
			}),
			stored({
				confirmations: Schema.Array(stored({})),
				suggestions: Schema.Array(stored({})),
				historyVersion: Schema.optionalKey(
					Schema.Int.pipe(Schema.check(Schema.makeFilter((version) => version !== 1))),
				),
			}),
		]),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
