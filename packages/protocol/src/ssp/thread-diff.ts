import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

export const THREAD_DIFF_OPEN_LINES_BUDGET = 1_500 as const;

export const ThreadDiffParams = args({
	threadId: ThreadIdString,
	baseCommit: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(128))),
	paths: Schema.optionalKey(Schema.Array(NonEmptyText.check(Schema.isMaxLength(512)))),
	statOnly: Schema.optionalKey(Schema.Boolean),
});
export type ThreadDiffParams = typeof ThreadDiffParams.Type;

export const ThreadDiffFileSummary = stored({
	path: NonEmptyText,
	status: Schema.Literals(["added", "modified", "deleted", "renamed", "untracked", "too_large"]),
	additions: NonNegInt,
	deletions: NonNegInt,
	lines: NonNegInt,
	collapsedByDefault: Schema.Boolean,
});
export type ThreadDiffFileSummary = typeof ThreadDiffFileSummary.Type;

export const ThreadDiffResult = stored({
	threadId: ThreadIdString,
	baseRef: Schema.NullOr(Schema.String),
	headRef: Schema.NullOr(Schema.String),
	truncated: Schema.Boolean,
	files: Schema.Array(ThreadDiffFileSummary),
	patch: Schema.String,
});
export type ThreadDiffResult = typeof ThreadDiffResult.Type;

export const threadDiffContracts = {
	"thread.diff": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: ThreadDiffParams,
		result: ThreadDiffResult,
	},
} as const satisfies Record<string, SspMethodContract>;
