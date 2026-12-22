import * as Schema from "effect/Schema";
import { GitObjectId, Hex64, NonEmptyText, NonNegInt } from "../fields.ts";
import { CommandIdString, ThreadIdString, ThreadRefString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	CheckpointResult,
	IntAboveZero,
	PortNumber,
	ThreadParams,
	WorkspaceDiffResult,
} from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const workspaceContracts = {
	"fs.list": {
		mutation: false,
		replay: "safe",
		params: args({ path: Schema.optionalKey(NonEmptyText) }),
		result: stored({
			path: NonEmptyText,
			parent: Schema.NullOr(NonEmptyText),
			entries: Schema.Array(
				stored({ name: NonEmptyText, path: NonEmptyText, kind: Schema.String }),
			),
		}),
	},
	"workspace.list": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: Schema.optionalKey(ThreadRefString) }),
		result: stored({
			workspaces: Schema.Array(
				stored({
					threadId: ThreadRefString,
					path: NonEmptyText,
					label: Schema.String,
					kind: Schema.Literal("thread"),
				}),
			),
		}),
	},
	"workspace.ports": {
		mutation: false,
		replay: "safe",
		params: ThreadParams,
		result: stored({ ports: Schema.Array(stored({ port: PortNumber, cmdId: CommandIdString })) }),
	},
	"workspace.search": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			query: Schema.String,
			limit: Schema.optionalKey(IntAboveZero),
		}),
		result: stored({
			entries: Schema.Array(
				stored({ name: NonEmptyText, path: NonEmptyText, kind: Schema.String }),
			),
			hasMore: Schema.Boolean,
		}),
	},
	"workspace.read": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadIdString, path: NonEmptyText }),
		result: stored({
			path: NonEmptyText,
			blob: stored({ hash: Hex64, size: NonNegInt, mime: NonEmptyText }),
		}),
	},
	"workspace.checkpoint": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			bindingId: NonEmptyText,
			kind: Schema.Literals([
				"pre_run",
				"post_run",
				"pre_action",
				"pre_restore",
				"migration",
				"pre_remove",
			]),
		}),
		result: CheckpointResult,
	},
	"workspace.restore": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			bindingId: NonEmptyText,
			target: NonEmptyText,
			targetEntryId: Schema.optionalKey(IntAboveZero),
			paths: Schema.optionalKey(Schema.Array(Schema.String)),
			overrideUserEdits: Schema.optionalKey(Schema.Array(Schema.String)),
			conversationId: Schema.optionalKey(IntAboveZero),
		}),
		result: stored({
			restored: Schema.Array(Schema.String),
			removed: Schema.Array(Schema.String),
			skippedUserEdits: Schema.Array(Schema.String),
			preRestore: NonEmptyText,
		}),
	},
	"workspace.diff": {
		mutation: false,
		replay: "safe",
		params: Schema.Union([
			args({
				bindingId: NonEmptyText,
				from: GitObjectId,
				to: Schema.Union([GitObjectId, Schema.Literal("worktree")]),
				paths: Schema.optionalKey(Schema.Array(NonEmptyText)),
				includePatch: Schema.optionalKey(Schema.Boolean),
			}),
			args({
				threadId: ThreadIdString,
				scope: Schema.Literal("call"),
				callId: NonEmptyText,
				paths: Schema.optionalKey(Schema.Array(NonEmptyText)),
			}),
			args({
				threadId: ThreadIdString,
				scope: Schema.Literal("turn"),
				submissionId: NonEmptyText,
				paths: Schema.optionalKey(Schema.Array(NonEmptyText)),
			}),
			args({
				threadId: ThreadIdString,
				scope: Schema.Literals(["thread", "uncommitted"]),
				paths: Schema.optionalKey(Schema.Array(NonEmptyText)),
			}),
		]),
		result: WorkspaceDiffResult,
	},
	"terminal.open": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, cols: IntAboveZero, rows: IntAboveZero }),
		result: stored({ terminalId: NonEmptyText }),
	},
	"terminal.write": {
		mutation: true,
		replay: "unsafe_no_retry",
		params: args({ terminalId: NonEmptyText, data: Schema.String }),
		result: stored({}),
	},
	"terminal.resize": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ terminalId: NonEmptyText, cols: IntAboveZero, rows: IntAboveZero }),
		result: stored({}),
	},
	"terminal.close": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ terminalId: NonEmptyText }),
		result: stored({}),
	},
	"terminal.info": {
		mutation: false,
		replay: "safe",
		params: args({ terminalId: NonEmptyText }),
		result: stored({ terminalId: NonEmptyText, threadId: ThreadRefString }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
