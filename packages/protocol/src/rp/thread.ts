import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, PosInt, Sha256Hex } from "../fields.ts";
import { PrincipalIdString, ThreadIdString, UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	AppCallRequest,
	ConversationPageParams,
	EventScheduleRows,
	IntAboveZero,
	OptionalBodyView,
	OptionalLimit50,
	OptionalWindow200,
	RewindPreview,
	ThreadInferenceParams,
} from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

const RpTranscriptModelMessage = stored({
	role: Schema.String,
	content: Schema.optionalKey(Schema.Unknown),
	toolCallId: Schema.optionalKey(Schema.String),
});

const TranscriptPageEntry = stored({
	id: PosInt,
	model: Schema.optionalKey(Schema.Array(RpTranscriptModelMessage)),
});

export const threadContracts = {
	"thread.withdraw": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({ thread: ThreadIdString, submission: Schema.String }),
		result: stored({ status: Schema.String }),
	},
	"thread.entries": {
		kind: "request",
		mutation: false,
		feature: "rp.forwardedCalls",
		params: ConversationPageParams,
		result: stored({
			entries: Schema.Array(TranscriptPageEntry),
			before: Schema.NullOr(NonNegInt),
			more: Schema.Boolean,
		}),
	},
	"thread.search": {
		kind: "request",
		mutation: false,
		feature: "rp.forwardedCalls",
		params: args({
			threadId: Schema.optionalKey(ThreadIdString),
			conversationId: Schema.optionalKey(Schema.String),
			query: Schema.String,
			limit: OptionalLimit50,
			before: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			hits: Schema.Array(
				stored({
					threadId: Schema.optionalKey(ThreadIdString),
					entryId: NonNegInt,
					conversationId: Schema.String,
					kind: Schema.String,
					snippet: Schema.String,
				}),
			),
			hasMore: Schema.Boolean,
		}),
	},
	"thread.configure": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: ThreadInferenceParams,
		result: stored({ appliesAt: Schema.String }),
	},
	"thread.skill.undo": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({ threadId: ThreadIdString, conversationId: IntAboveZero, callId: NonEmptyText }),
		result: stored({ applied: Schema.Boolean }),
	},
	"thread.compact": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({ threadId: ThreadIdString, mode: Schema.optionalKey(Schema.Literal("refresh")) }),
		result: stored({
			task: Schema.String,
			status: Schema.optionalKey(Schema.String),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"thread.tool.stop": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({
			threadId: ThreadIdString,
			conversationId: IntAboveZero,
			taskId: IntAboveZero,
			callId: NonEmptyText,
		}),
		result: stored({ outcome: Schema.String }),
	},
	"thread.continue": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({ thread: ThreadIdString }),
		result: stored({ status: Schema.String, submission: Schema.String }),
	},
	"thread.rewind.preview": {
		kind: "request",
		mutation: false,
		feature: "rp.forwardedCalls",
		params: args({
			threadId: ThreadIdString,
			toEntryId: NonNegInt,
			conversationId: Schema.optionalKey(IntAboveZero),
		}),
		result: RewindPreview,
	},
	"thread.rewind": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({
			threadId: ThreadIdString,
			toEntryId: NonNegInt,
			conversationId: Schema.optionalKey(IntAboveZero),
			restoreFiles: Schema.Boolean,
			mode: Schema.optionalKey(Schema.Literal("regenerate")),
			continueFromHere: Schema.optionalKey(Schema.Literal(true)),
		}),
		result: stored({ task: Schema.String }),
	},
	"thread.fork": {
		kind: "request",
		mutation: true,
		params: stored({
			atEntryId: NonNegInt,
			targetThreadId: ThreadIdString,
			targetDirectory: NonEmptyText,
			workspace: Schema.Literals(["shared", "worktree"]),
			requestId: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({ task: Schema.String, thread: ThreadIdString, conversationId: IntAboveZero }),
	},
	"thread.timers.list": {
		kind: "request",
		mutation: false,
		feature: "rp.forwardedCalls",
		params: args({ threadId: ThreadIdString, after: Schema.optionalKey(NonEmptyText) }),
		result: EventScheduleRows,
	},
	"thread.timers.control": {
		kind: "request",
		mutation: true,
		feature: "rp.forwardedCalls",
		params: args({
			threadId: ThreadIdString,
			id: NonEmptyText,
			control: Schema.Literals(["pause", "resume", "remove"]),
		}),
		result: stored({ state: Schema.String }),
	},
	"thread.prepare": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({ prepared: Schema.Literal(true) }),
	},
	"thread.subscribe": {
		kind: "request",
		mutation: false,
		params: stored({
			conversationId: IntAboveZero,
			class: Schema.String,
			projectionId: Schema.optionalKey(NonEmptyText),
			relayPlan: Schema.optionalKey(Schema.Literals(["paid", "free"])),
			view: OptionalBodyView,
			from: Schema.optionalKey(NonNegInt),
			window: OptionalWindow200,
			docs: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
		result: stored({
			cursor: stored({ epoch: NonNegInt, live: NonNegInt, head: NonNegInt }),
			body: Schema.Literal("value"),
			gap: Schema.optionalKey(stored({ afterEntryId: NonNegInt, beforeEntryId: NonNegInt })),
			restored: Schema.optionalKey(stored({ headEntryId: NonNegInt })),
		}),
	},
	"thread.unsubscribe": {
		kind: "request",
		mutation: false,
		params: stored({
			conversationId: IntAboveZero,
			class: Schema.String,
			projectionId: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({}),
	},
	"thread.viewAction": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			owner: Schema.Union([PrincipalIdString, Schema.Literal("local")]),
			request: AppCallRequest,
		}),
		result: stored({ result: Schema.Json }),
	},
	"blob.stat": {
		kind: "request",
		mutation: false,
		params: stored({
			sha256: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
		}),
		result: Schema.NullOr(
			stored({
				bytes: NonNegInt,
				mediaType: Schema.String,
				name: Schema.optionalKey(Schema.String),
			}),
		),
	},
	"blob.read": {
		kind: "request",
		mutation: false,
		params: stored({
			hash: Schema.optionalKey(Sha256Hex),
			cmdId: Schema.optionalKey(NonEmptyText),
			conversationId: Schema.optionalKey(IntAboveZero),
			offset: Schema.optionalKey(NonNegInt),
			length: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			sha256: Sha256Hex,
			size: NonNegInt,
			bytes: NonNegInt,
			mediaType: Schema.String,
			dataBase64Url: Schema.String,
		}),
	},
	"blob.adopt": {
		kind: "request",
		mutation: true,
		params: stored({
			uploadPath: NonEmptyText,
			sha256: Sha256Hex,
			bytes: NonNegInt,
			mediaType: NonEmptyText,
			name: Schema.optionalKey(Schema.String),
			requestId: UuidV7,
		}),
		result: stored({
			sha256: Sha256Hex,
			bytes: NonNegInt,
			mediaType: Schema.String,
			name: Schema.optionalKey(Schema.String),
			width: Schema.optionalKey(IntAboveZero),
			height: Schema.optionalKey(IntAboveZero),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
