import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, TraceParent } from "../fields.ts";
import { ProjectIdString, StaffIdString, ThreadIdString, UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	OperationReceipt,
	OptionalMemorySources,
	OptionalWindow200,
	P256PublicJwk,
	StaffBinding,
	ViewRowsPage,
} from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

const CallProvenance = stored({
	causeTrace: Schema.optionalKey(TraceParent),
	notifyReceipt: Schema.optionalKey(Schema.Literal(true)),
	questionTask: Schema.optionalKey(IntAboveZero),
	producerEntry: Schema.optionalKey(NonEmptyText),
	boardQuotes: Schema.optionalKey(
		Schema.Array(
			stored({
				entryId: NonEmptyText,
				kind: Schema.Literals(["event", "web"]),
				from: NonEmptyText,
				boundary: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{16}$/u))),
				start: NonNegInt,
				end: IntAboveZero,
			}),
		),
	),
	memorySources: OptionalMemorySources,
	threadId: ThreadIdString,
	taskId: Schema.String,
	toolCallId: Schema.String,
	originMessageId: Schema.optionalKey(Schema.String),
	ownerEntry: Schema.optionalKey(Schema.String),
	ownerChannel: Schema.optionalKey(Schema.Literal(true)),
	projectId: ProjectIdString,
	generation: NonNegInt,
	seat: Schema.Union([Schema.Literals(["chief", "manager"]), StaffIdString]),
	params: Schema.String,
});

export const projectContracts = {
	"errand.finish": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			input: args({ result: Schema.Json }),
		}),
		result: OperationReceipt,
	},
	"project.op": {
		kind: "request",
		mutation: true,
		params: stored({ binding: StaffBinding, call: CallProvenance, requestId: UuidV7 }),
		result: OperationReceipt,
	},
	"project.read": {
		kind: "request",
		mutation: false,
		params: stored({
			binding: StaffBinding,
			request: stored({
				projectId: ProjectIdString,
				view: Schema.Literals([
					"overview",
					"self",
					"staff",
					"staff_profile",
					"work",
					"work_item",
					"decisions",
					"board",
					"reports",
					"report",
					"usage",
					"metrics",
					"memory",
					"events",
					"ops",
					"tool_failures",
					"activity",
				]),
				version: Schema.optionalKey(IntAboveZero),
				id: Schema.optionalKey(NonEmptyText),
				query: Schema.optionalKey(Schema.String),
				subject: Schema.optionalKey(NonEmptyText),
				period: Schema.optionalKey(NonEmptyText),
				cursor: Schema.optionalKey(NonEmptyText),
				limit: OptionalWindow200,
			}),
		}),
		result: ViewRowsPage,
	},
	"project.observe": {
		kind: "request",
		mutation: false,
		params: stored({ binding: StaffBinding, call: CallProvenance }),
		result: Schema.Union([
			stored({ kind: Schema.Literal("done"), receipt: OperationReceipt }),
			stored({ kind: Schema.Literals(["absent", "unknown"]) }),
		]),
	},
	"project.grant.current": {
		kind: "request",
		mutation: false,
		params: stored({
			threadId: ThreadIdString,
			includeWorkingNotes: Schema.optionalKey(Schema.Literal(true)),
		}),
		result: stored({
			binding: Schema.optionalKey(StaffBinding),
			workingNotes: Schema.optionalKey(Schema.String),
		}),
	},
	"project.grant.observe": {
		kind: "request",
		mutation: false,
		params: stored({ threadId: ThreadIdString, requestId: Schema.String }),
		result: stored({ installed: Schema.Boolean }),
	},
	"project.grant.install": {
		kind: "request",
		mutation: true,
		params: stored({ requestId: UuidV7, binding: StaffBinding, homePublicKey: P256PublicJwk }),
		result: stored({ installed: Schema.Boolean }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
