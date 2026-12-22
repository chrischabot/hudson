import * as Schema from "effect/Schema";
import { NonNegInt } from "../fields.ts";
import { ThreadRefString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const THREAD_TURNS_DEFAULT_LIMIT = 20 as const;
export const THREAD_TURNS_DEFAULT_PREVIEW_BYTES = 1024 as const;

const ThreadTurnPreviewKind = Schema.Literals([
	"user",
	"assistant",
	"tool_result",
	"notice",
	"compaction",
	"wake",
	"reset",
]);

export const ThreadTurnPreviewRow = stored({
	entryId: NonNegInt,
	kind: ThreadTurnPreviewKind,
	role: Schema.optionalKey(Schema.String),
	createdMs: NonNegInt,
	previewText: Schema.String,
	truncated: Schema.Boolean,
	toolCount: Schema.optionalKey(NonNegInt),
	hasArtifacts: Schema.optionalKey(Schema.Boolean),
});

export type ThreadTurnPreviewRow = typeof ThreadTurnPreviewRow.Type;

const ThreadTurnsParams = args({
	threadId: ThreadRefString,
	conversationId: Schema.optionalKey(IntAboveZero),
	limitRows: Schema.optionalKey(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
	),
	maxPreviewBytes: Schema.optionalKey(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(128), Schema.isLessThanOrEqualTo(4096)),
	),
});

const ThreadTurnsResult = stored({
	threadId: ThreadRefString,
	conversationId: IntAboveZero,
	turns: Schema.Array(ThreadTurnPreviewRow),
	truncated: Schema.Boolean,
	totalEntries: NonNegInt,
	hasMore: Schema.Boolean,
});

export const threadTurnsContracts = {
	"thread.turns": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: ThreadTurnsParams,
		result: ThreadTurnsResult,
	},
} as const satisfies Record<string, SspMethodContract>;
