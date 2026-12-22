import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { HostIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const BriefStateUpdate = args({
	briefId: NonEmptyText.check(Schema.isMaxLength(256)),
	read: Schema.optionalKey(Schema.Boolean),
	archived: Schema.optionalKey(Schema.Boolean),
});

export const BriefStateResult = stored({
	briefId: NonEmptyText,
	read: Schema.Boolean,
	archived: Schema.Boolean,
	updatedAtMs: NonNegInt,
});
export type BriefStateResult = typeof BriefStateResult.Type;

export const BriefSetStateParams = args({
	hostId: Schema.optionalKey(HostIdString),
	briefId: NonEmptyText.check(Schema.isMaxLength(256)),
	read: Schema.optionalKey(Schema.Boolean),
	archived: Schema.optionalKey(Schema.Boolean),
});
export type BriefSetStateParams = typeof BriefSetStateParams.Type;

export const BriefSetStatesParams = args({
	hostId: Schema.optionalKey(HostIdString),
	updates: Schema.Array(BriefStateUpdate).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type BriefSetStatesParams = typeof BriefSetStatesParams.Type;

export const BriefSetStatesResult = stored({
	results: Schema.Array(BriefStateResult),
});
export type BriefSetStatesResult = typeof BriefSetStatesResult.Type;

export const BriefDecisionSubmission = args({
	questionId: NonEmptyText.check(Schema.isMaxLength(256)),
	needId: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(256))),
	decisionId: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(256))),
	questionText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
	selectedOptions: Schema.optionalKey(Schema.Array(Schema.String)),
	text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(6_000))),
	skipped: Schema.optionalKey(Schema.Boolean),
	nonce: NonEmptyText.check(Schema.isMaxLength(128)),
});
export type BriefDecisionSubmission = typeof BriefDecisionSubmission.Type;

export const BriefSyncDecisionsParams = args({
	briefId: NonEmptyText.check(Schema.isMaxLength(256)),
	docKey: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(512))),
	threadId: Schema.optionalKey(ThreadIdString),
	submissions: Schema.Array(BriefDecisionSubmission).check(Schema.isMaxLength(64)),
});
export type BriefSyncDecisionsParams = typeof BriefSyncDecisionsParams.Type;

export const BriefResolvedDecision = stored({
	nonce: NonEmptyText,
	needId: Schema.NullOr(NonEmptyText),
	questionId: NonEmptyText,
	status: Schema.Literals(["resolved", "unmatched", "stale"]),
});
export type BriefResolvedDecision = typeof BriefResolvedDecision.Type;

export const BriefSyncedNeed = stored({
	needId: NonEmptyText,
	version: NonNegInt,
	question: Schema.String,
	options: Schema.Array(Schema.String),
	status: Schema.Literals(["open", "answered", "dismissed"]),
});
export type BriefSyncedNeed = typeof BriefSyncedNeed.Type;

export const BriefSyncDecisionsResult = stored({
	resolved: Schema.Array(BriefResolvedDecision),
	openNeeds: Schema.Array(BriefSyncedNeed),
});
export type BriefSyncDecisionsResult = typeof BriefSyncDecisionsResult.Type;

export const briefContracts = {
	"brief.setState": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: BriefSetStateParams,
		result: BriefStateResult,
	},
	"brief.setStates": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: BriefSetStatesParams,
		result: BriefSetStatesResult,
	},
	"brief.syncDecisions": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: BriefSyncDecisionsParams,
		result: BriefSyncDecisionsResult,
	},
} as const satisfies Record<string, SspMethodContract>;
