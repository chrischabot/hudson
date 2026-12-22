import * as Schema from "effect/Schema";
import {
	Base64Url64,
	Base64UrlString,
	Hex64,
	IsoDate,
	IsoDateTime,
	NonEmptyText,
	NonNegInt,
	SemverString,
} from "../fields.ts";
import { HostIdString, OwnerRuleIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, Money, OptionalNonNegNum } from "../shapes.ts";
import { isValidReleaseVersion, type SspMethodContract } from "./primitives.ts";

const LedgerTokenKinds = stored({
	input: NonNegInt,
	output: NonNegInt,
	cachedInput: NonNegInt,
	reasoning: NonNegInt,
});

const LedgerUsageTotals = {
	requests: Schema.optionalKey(NonNegInt),
	tokenKinds: Schema.optionalKey(LedgerTokenKinds),
	estimatedCredits: OptionalNonNegNum,
	cacheReadRatio: OptionalNonNegNum,
	byTrigger: Schema.optionalKey(
		Schema.Array(
			stored({
				trigger: NonEmptyText,
				requests: NonNegInt,
				tokenKinds: LedgerTokenKinds,
				estimatedCredits: OptionalNonNegNum,
				cacheReadRatio: OptionalNonNegNum,
			}),
		),
	),
};

export const auditContracts = {
	"audit.export.record": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			scope: Schema.Union([
				args({ kind: Schema.Literal("account") }),
				args({ kind: Schema.Literal("project"), project: ProjectIdString }),
				args({ kind: Schema.Literal("thread"), thread: ThreadIdString }),
			]),
			manifestSha256: Hex64,
		}),
		result: stored({ seq: IntAboveZero }),
	},
	"audit.purge": {
		mutation: true,
		replay: "unsafe_no_retry",
		directLocalOnly: true,
		params: args({ before: IsoDate }),
		result: stored({ segments: NonNegInt, throughSeq: NonNegInt }),
	},
	"audit.query": {
		mutation: false,
		replay: "safe",
		params: args({
			thread: Schema.optionalKey(ThreadIdString),
			project: Schema.optionalKey(ProjectIdString),
			agent: Schema.optionalKey(Schema.String),
			rule: Schema.optionalKey(OwnerRuleIdString),
			kind: Schema.optionalKey(Schema.String),
			since: Schema.optionalKey(IsoDateTime),
			fromSeq: Schema.optionalKey(NonNegInt),
			limit: Schema.Int.pipe(
				Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500)),
			),
		}),
		result: stored({
			records: Schema.Array(
				stored({
					update: Schema.optionalKey(
						stored({
							id: NonEmptyText,
							targetVersion: SemverString.pipe(
								Schema.check(Schema.makeFilter(isValidReleaseVersion)),
							),
							fromVersion: Schema.optionalKey(
								SemverString.pipe(Schema.check(Schema.makeFilter(isValidReleaseVersion))),
							),
							outcome: Schema.optionalKey(Schema.String),
						}),
					),
					seq: NonNegInt,
					prevHash: Schema.String,
					at: IsoDateTime,
					host: HostIdString,
					kind: Schema.String,
					thread: Schema.optionalKey(ThreadIdString),
					project: Schema.optionalKey(ProjectIdString),
				}),
			),
			nextSeq: Schema.optionalKey(NonNegInt),
		}),
	},
	"audit.explain": {
		mutation: false,
		replay: "safe",
		params: args({ seq: NonNegInt }),
		result: stored({ seq: NonNegInt, explanation: Schema.String }),
	},
	"audit.verify": {
		mutation: false,
		replay: "safe",
		params: args({
			checkpoints: Schema.optionalKey(
				Schema.Array(
					args({ host: HostIdString, seq: IntAboveZero, hash: Hex64, signature: Base64Url64 }),
				).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
			),
		}),
		result: stored({
			ok: Schema.Boolean,
			firstInvalidSeq: Schema.optionalKey(NonNegInt),
			checkpointsVerified: Schema.optionalKey(NonNegInt),
			deviceCheckpointsReceived: Schema.optionalKey(NonNegInt),
		}),
	},
	"audit.checkpoints": {
		mutation: false,
		replay: "safe",
		params: args({
			afterSeq: Schema.optionalKey(NonNegInt),
			limit: Schema.optionalKey(
				Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
			),
		}),
		result: stored({
			checkpoints: Schema.Array(
				stored({
					seq: NonNegInt,
					hash: Schema.String,
					host: Schema.optionalKey(HostIdString),
					signature: Schema.optionalKey(Base64Url64),
				}),
			),
		}),
	},
	"ledger.query": {
		mutation: false,
		replay: "safe",
		params: args({
			scope: Schema.Union([
				args({ kind: Schema.Literal("account") }),
				args({ kind: Schema.Literal("thread"), ref: ThreadIdString }),
				args({ kind: Schema.Literal("project"), ref: ProjectIdString }),
				args({ kind: Schema.Literals(["staff", "chief"]), ref: NonEmptyText }),
			]),
			from: IsoDateTime,
			to: IsoDateTime,
			groupBy: Schema.Literals([
				"thread",
				"project",
				"agent",
				"staff",
				"item",
				"merchant",
				"purpose",
				"day",
			]),
			payments: Schema.optionalKey(
				args({
					after: Schema.optionalKey(args({ startedAt: IsoDateTime, effectKey: NonEmptyText })),
					limit: Schema.optionalKey(
						Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
					),
				}),
			),
		}),
		result: stored({
			usage: stored({
				...LedgerUsageTotals,
				money: Schema.Array(Money),
				unmeasuredPayments: NonNegInt,
				days: Schema.Array(
					stored({
						date: IsoDate,
						...LedgerUsageTotals,
						money: Schema.Array(Money),
						unmeasuredPayments: NonNegInt,
					}),
				),
			}),
			payments: stored({
				items: Schema.Array(
					stored({
						effectKey: NonEmptyText,
						thread: NonEmptyText,
						agent: NonEmptyText,
						project: Schema.optionalKey(NonEmptyText),
						merchant: Schema.optionalKey(Schema.String),
						what: Schema.optionalKey(Schema.String),
						amount: Schema.optionalKey(Money),
						instrument: Schema.optionalKey(Schema.String),
						authorisedBy: NonEmptyText,
						staff: Schema.optionalKey(Schema.String),
						seat: Schema.optionalKey(Schema.String),
						roleInstance: Schema.optionalKey(Schema.String),
						workItem: Schema.optionalKey(Schema.String),
						receiptDigest: Schema.optionalKey(Schema.String),
						startedAt: IsoDateTime,
						settledAt: Schema.optionalKey(IsoDateTime),
						state: Schema.String,
					}),
				),
				next: Schema.optionalKey(stored({ startedAt: IsoDateTime, effectKey: NonEmptyText })),
			}),
			rows: Schema.Array(
				stored({
					key: Schema.String,
					money: Schema.Array(Money),
					unmeasuredPayments: NonNegInt,
					tokens: Schema.optionalKey(NonNegInt),
					credits: OptionalNonNegNum,
				}),
			),
		}),
	},
	"keys.threads": {
		mutation: false,
		replay: "safe",
		params: args({
			threads: Schema.optionalKey(
				Schema.Array(
					args({
						threadId: ThreadIdString,
						tkid: Schema.optionalKey(NonNegInt),
						epoch: Schema.optionalKey(NonNegInt),
					}),
				),
			),
		}),
		result: stored({
			keys: Schema.Array(
				stored({
					threadId: ThreadIdString,
					tkid: NonNegInt,
					epoch: NonNegInt,
					key: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
				}),
			),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
