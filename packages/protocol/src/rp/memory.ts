import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString, ThreadIdString, UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

export const memoryContracts = {
	"memory.child.sources": {
		kind: "request",
		mutation: false,
		params: stored({
			scope: Schema.Union([AccountIdString, ProjectIdString]),
			homeThreadId: ThreadIdString,
			selection: Schema.Union([
				stored({ kind: Schema.Literal("run"), runId: Schema.String }),
				stored({ kind: Schema.Literal("reference"), ref: Schema.String }),
			]),
		}),
		result: stored({
			entries: Schema.Array(
				stored({
					writerOrigin: Schema.optionalKey(
						stored({
							class: NonEmptyText,
							sourceEntryId: NonEmptyText,
							scope: NonEmptyText,
							principal: Schema.optionalKey(NonEmptyText),
							channel: Schema.optionalKey(NonEmptyText),
							verified: Schema.Boolean,
						}),
					),
					ref: Schema.String,
					at: NonNegInt,
					text: Schema.String,
					surface: Schema.String,
					kind: Schema.Literals(["owner_message", "interaction_answer"]),
					origin: Schema.Literals(["owner", "owner_channel"]),
					intent: Schema.Literals(["remember", "forget", "none"]),
					relayed: Schema.Literal(false),
				}),
			),
		}),
	},
	"memory.child.turn": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			group: stored({
				groupId: Schema.String,
				scope: Schema.Union([AccountIdString, ProjectIdString]),
				homeThreadId: ThreadIdString,
				modelClass: Schema.Literals(["utility", "standard"]),
			}),
			turnId: Schema.String,
			prompt: Schema.String,
		}),
		result: stored({
			text: Schema.String,
			calls: Schema.Array(stored({ id: Schema.String, name: Schema.String, args: Schema.Json })),
			done: Schema.Boolean,
			hasCalls: Schema.Boolean,
		}),
	},
	"memory.child.finish": {
		kind: "request",
		mutation: true,
		params: stored({ requestId: UuidV7, groupId: Schema.String, homeThreadId: ThreadIdString }),
		result: stored({}),
	},
	"memory.read": {
		kind: "request",
		mutation: false,
		params: args({
			input: Schema.Record(Schema.String, Schema.Unknown),
			workspacePath: Schema.optionalKey(NonEmptyText),
			projectId: Schema.optionalKey(ProjectIdString),
		}),
		result: stored({ value: Schema.Record(Schema.String, Schema.Unknown) }),
	},
	"memory.write": {
		kind: "request",
		mutation: true,
		params: args({
			input: Schema.Record(Schema.String, Schema.Unknown),
			workspacePath: Schema.optionalKey(NonEmptyText),
			projectId: Schema.optionalKey(ProjectIdString),
			sourceRef: Schema.optionalKey(NonEmptyText),
			origin: Schema.optionalKey(NonEmptyText),
			callId: Schema.optionalKey(NonEmptyText),
			requestId: UuidV7,
		}),
		result: stored({ value: Schema.Record(Schema.String, Schema.Unknown) }),
	},
	"memory.standing": {
		kind: "request",
		mutation: false,
		params: args({
			workspacePath: Schema.optionalKey(NonEmptyText),
			projectId: Schema.optionalKey(ProjectIdString),
			includePrivate: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			privateStanding: Schema.optionalKey(Schema.Boolean),
			markdown: Schema.String,
			entryIds: Schema.optionalKey(Schema.Array(NonEmptyText)),
			versions: Schema.Record(Schema.String, NonNegInt),
			accountId: Schema.optionalKey(Schema.NullOr(AccountIdString)),
			projectId: Schema.optionalKey(Schema.NullOr(ProjectIdString)),
		}),
	},
	"memory.salience": {
		kind: "request",
		mutation: true,
		params: args({
			spanRef: NonEmptyText,
			transcript: NonEmptyText,
			harness: Schema.optionalKey(Schema.String),
			workspacePath: Schema.optionalKey(NonEmptyText),
			projectId: Schema.optionalKey(ProjectIdString),
			requestId: UuidV7,
		}),
		result: stored({
			recorded: Schema.Boolean,
			state: Schema.optionalKey(Schema.String),
			score: Schema.optionalKey(Schema.Finite),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
