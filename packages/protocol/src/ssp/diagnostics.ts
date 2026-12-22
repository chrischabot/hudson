import * as Schema from "effect/Schema";
import { Base64UrlString, IsoDateTime, NonEmptyText, NonNegInt } from "../fields.ts";
import {
	AccountIdString,
	PrincipalIdString,
	ProjectIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import { AccountLogEntry } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const OptionalAttestations = Schema.optionalKey(
	Schema.Array(
		stored({
			account: AccountIdString,
			seq: NonNegInt,
			hash: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
			ts: NonNegInt,
			principal: PrincipalIdString,
			sig: Base64UrlString.pipe(Schema.check(Schema.isMinLength(86), Schema.isMaxLength(86))),
		}),
	),
);

export const diagnosticsContracts = {
	"diagnostics.logs.tail": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			source: Schema.String,
			thread: Schema.optionalKey(ThreadIdString),
			since: Schema.optionalKey(IsoDateTime),
			level: Schema.optionalKey(Schema.String),
			limit: Schema.Int.pipe(
				Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1048576)),
			),
		}),
		result: stored({
			lines: Schema.Array(Schema.String),
			cursor: Schema.optionalKey(Schema.String),
		}),
	},
	"diagnostics.trace.find": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			from: Schema.optionalKey(IsoDateTime),
			to: Schema.optionalKey(IsoDateTime),
			limit: Schema.optionalKey(
				Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
			),
			threadId: Schema.optionalKey(ThreadIdString),
		}),
		result: stored({ traces: Schema.Array(stored({})) }),
	},
	"diagnostics.trace.get": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: Schema.Union([
			args({
				threadId: ThreadIdString,
				traceId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[\da-f]{32}$/u))),
			}),
			args({ threadId: ThreadIdString, submissionId: NonNegInt }),
		]),
		result: stored({ spans: Schema.Array(stored({})) }),
	},
	"diagnostics.metrics.find": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			from: Schema.optionalKey(IsoDateTime),
			to: Schema.optionalKey(IsoDateTime),
			limit: Schema.optionalKey(
				Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
			),
			name: Schema.optionalKey(Schema.String),
		}),
		result: stored({ metrics: Schema.Array(stored({})) }),
	},
	"diagnostics.crashes.list": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			from: Schema.optionalKey(IsoDateTime),
			to: Schema.optionalKey(IsoDateTime),
			limit: Schema.optionalKey(
				Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500))),
			),
		}),
		result: stored({ crashes: Schema.Array(stored({})) }),
	},
	"diagnostics.crashes.get": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({ id: Schema.String }),
		result: stored({ crash: stored({}) }),
	},
	"diagnostics.tools.failures": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			project: Schema.optionalKey(ProjectIdString),
			sinceHours: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
		}),
		result: stored({
			rows: Schema.Array(
				stored({ tool: Schema.String, errorClass: Schema.String, count: NonNegInt }),
			),
		}),
	},
	"diagnostics.doctor.run": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({ inspectComputer: Schema.optionalKey(Schema.Literal(true)) }),
		result: stored({
			findings: Schema.Array(stored({})),
			policySettingsRevision: Schema.optionalKey(NonNegInt),
		}),
	},
	"diagnostics.bundle.create": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({
			thread: Schema.optionalKey(ThreadIdString),
			since: Schema.optionalKey(NonNegInt),
			include: Schema.optionalKey(
				Schema.Array(
					Schema.String.pipe(
						Schema.check(
							Schema.isPattern(/^(?![\s\S]*(?:transcript|mini[\s_.-]*dump|\.dmp))[\s\S]*$/iu),
						),
					),
				),
			),
			transcript: Schema.optionalKey(args({ thread: ThreadIdString, title: NonEmptyText })),
			minidumps: Schema.optionalKey(Schema.Literal(true)),
		}).pipe(
			Schema.check(
				Schema.makeFilter(({ thread, transcript }) => !transcript || transcript.thread === thread),
			),
		),
		result: Schema.Union([
			stored({
				id: UuidV7,
				archiveBytes: IntAboveZero,
				files: Schema.Array(stored({ name: NonEmptyText, bytes: NonNegInt })),
				partial: Schema.optionalKey(Schema.Array(Schema.String)),
				unavailable: Schema.optionalKey(Schema.Array(Schema.String)),
				offers: Schema.optionalKey(
					stored({
						transcript: Schema.optionalKey(stored({ thread: ThreadIdString, title: NonEmptyText })),
						minidumps: Schema.optionalKey(stored({ count: NonNegInt })),
					}),
				),
			}),
			stored({
				id: Schema.String,
				archiveBytes: Schema.optionalKey(Schema.Never),
				files: Schema.optionalKey(Schema.Never),
				partial: Schema.optionalKey(Schema.Never),
				unavailable: Schema.optionalKey(Schema.Never),
				offers: Schema.optionalKey(Schema.Never),
			}),
		]),
	},
	"diagnostics.bundle.read": {
		mutation: false,
		replay: "safe",
		feature: "diagnostics.v1",
		params: args({ id: UuidV7, offset: NonNegInt }),
		result: stored({ offset: NonNegInt, total: NonNegInt }).pipe(
			Schema.check(Schema.makeFilter(({ offset, total }) => offset <= total)),
		),
	},
	"log.entries": {
		mutation: false,
		replay: "safe",
		params: args({ after: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(-1))) }),
		result: stored({
			head: stored({
				seq: NonNegInt,
				hash: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
			}),
			entries: Schema.Array(AccountLogEntry),
			attestations: OptionalAttestations,
		}),
	},
	"log.push": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			entries: Schema.Array(AccountLogEntry).pipe(Schema.check(Schema.isMinLength(1))),
			attestations: OptionalAttestations,
		}),
		result: stored({
			seq: NonNegInt,
			hash: Base64UrlString.pipe(Schema.check(Schema.isMinLength(43), Schema.isMaxLength(43))),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
