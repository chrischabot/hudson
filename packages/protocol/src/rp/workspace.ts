import * as Schema from "effect/Schema";
import { GitObjectId, NonEmptyText, NonNegInt } from "../fields.ts";
import { UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { CheckpointResult, IntAboveZero, WorkspaceDiffResult, WorkspacePolicy } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const workspaceContracts = {
	"workspace.handoff": {
		kind: "request",
		mutation: true,
		params: stored({
			bindingId: Schema.String,
			conversationId: IntAboveZero,
			predecessorRoot: Schema.String,
			requestId: UuidV7,
		}),
		result: Schema.Union([
			stored({
				handoff: Schema.Literal("completed"),
				bindingId: Schema.String,
				predecessorRoot: Schema.String,
				checkout: Schema.String,
				head: Schema.String,
				cwdRelative: Schema.String,
			}),
			stored({
				reason: Schema.Literals([
					"not_shared",
					"binding_changed",
					"unborn",
					"unmerged_index",
					"incomplete_snapshot",
					"dirty_submodules",
					"unavailable",
				]),
			}),
		]),
	},
	"workspace.status": {
		kind: "request",
		mutation: false,
		params: stored({
			bindingId: NonEmptyText,
			conversationId: IntAboveZero,
			runId: Schema.optionalKey(IntAboveZero),
		}),
		result: stored({
			bindingId: NonEmptyText,
			checkout: Schema.String,
			source: Schema.String,
			isolation: Schema.Literals(["shared", "worktree", "clone", "sandbox"]),
			repository: stored({
				repositoryId: Schema.String,
				provider: Schema.String,
				host: Schema.String,
				owner: Schema.optionalKey(Schema.String),
				name: Schema.optionalKey(Schema.String),
				defaultBranch: Schema.optionalKey(Schema.String),
			}),
			policy: WorkspacePolicy,
			remoteName: Schema.NullOr(Schema.String),
			branch: Schema.NullOr(Schema.String),
			head: Schema.NullOr(Schema.String),
			baseRef: Schema.NullOr(Schema.String),
			baseSha: Schema.NullOr(Schema.String),
			ahead: NonNegInt,
			behind: NonNegInt,
			files: Schema.Array(
				stored({
					path: Schema.String,
					status: Schema.String,
					previousPath: Schema.optionalKey(Schema.String),
					added: Schema.NullOr(NonNegInt),
					removed: Schema.NullOr(NonNegInt),
				}),
			),
			setup: Schema.String,
			ports: Schema.Array(stored({ cmdId: Schema.String, port: NonNegInt })),
		}),
	},
	"workspace.checkpoint": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			bindingId: NonEmptyText,
			conversationId: IntAboveZero,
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
	"workspace.diff": {
		kind: "request",
		mutation: false,
		params: args({
			bindingId: NonEmptyText,
			from: GitObjectId,
			to: Schema.Union([GitObjectId, Schema.Literal("worktree")]),
			paths: Schema.optionalKey(Schema.Array(NonEmptyText)),
			includePatch: Schema.optionalKey(Schema.Boolean),
		}),
		result: WorkspaceDiffResult,
	},
	"workspace.restore": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			bindingId: NonEmptyText,
			conversationId: IntAboveZero,
			target: NonEmptyText,
			targetEntryId: Schema.optionalKey(IntAboveZero),
			paths: Schema.optionalKey(Schema.Array(Schema.String)),
			overrideUserEdits: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
		result: stored({
			restored: Schema.Array(Schema.String),
			removed: Schema.Array(Schema.String),
			skippedUserEdits: Schema.Array(Schema.String),
			preRestore: NonEmptyText,
		}),
	},
	"workspace.open": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({
			mcpUrl: NonEmptyText,
			mcpToken: NonEmptyText,
			helperUrl: NonEmptyText,
			helperToken: NonEmptyText,
			sandboxPort: NonNegInt,
			sandboxToken: NonEmptyText,
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
