import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, TraceParent } from "../fields.ts";
import {
	BatchIdString,
	DecisionIdString,
	EventGroupIdString,
	EventIdString,
	InteractionIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	OperationReceipt,
	OptionalAccess,
	OptionalEventFilter,
	OptionalMemorySources,
	OptionalNonNegNum,
	OptionalWindow200,
	TrimmedText,
} from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const accountContracts = {
	"account.question.apply": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			taskId: Schema.String,
			toolCallId: Schema.String,
			questionTask: Schema.optionalKey(IntAboveZero),
			op: Schema.Literals(["decision_ask", "decision_withdraw"]),
			args: Schema.Record(Schema.String, Schema.Json),
		}),
		result: OperationReceipt,
	},
	"account.question.interaction": {
		kind: "request",
		mutation: false,
		params: stored({ decisionId: DecisionIdString }),
		result: stored({ interactionId: InteractionIdString }),
	},
	"account.chief.read": {
		kind: "request",
		mutation: false,
		params: stored({
			taskId: Schema.String,
			toolCallId: Schema.String,
			action: Schema.Union([
				stored({
					kind: Schema.Literal("snapshot"),
					input: Schema.Union([
						args({
							part: Schema.Literals([
								"self",
								"organisation",
								"hosts",
								"capabilities",
								"owner_settings",
								"memory",
							]),
							version: Schema.optionalKey(IntAboveZero),
							id: Schema.optionalKey(NonEmptyText),
							query: Schema.optionalKey(Schema.String),
							subject: Schema.optionalKey(NonEmptyText),
							period: Schema.optionalKey(NonEmptyText),
							cursor: Schema.optionalKey(NonEmptyText),
							limit: OptionalWindow200,
						}),
						args({
							project: TrimmedText,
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
							]),
							version: Schema.optionalKey(IntAboveZero),
							id: Schema.optionalKey(NonEmptyText),
							query: Schema.optionalKey(Schema.String),
							subject: Schema.optionalKey(NonEmptyText),
							period: Schema.optionalKey(NonEmptyText),
							cursor: Schema.optionalKey(NonEmptyText),
							limit: OptionalWindow200,
						}),
						args({
							view: Schema.Literals([
								"registry",
								"settings",
								"role_library",
								"memory",
								"proposals",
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
					]),
				}),
				stored({ kind: Schema.Literal("directory") }),
				stored({
					kind: Schema.Literal("events"),
					input: args({
						ids: Schema.optionalKey(
							Schema.Array(Schema.Union([EventGroupIdString, EventIdString])),
						),
						batch: Schema.optionalKey(BatchIdString),
						filter: OptionalEventFilter,
						detail: Schema.optionalKey(Schema.Literals(["summary", "typed", "raw"])),
						limit: Schema.optionalKey(
							Schema.Int.pipe(
								Schema.check(
									Schema.isGreaterThanOrEqualTo(1),
									Schema.isLessThanOrEqualTo(100),
									Schema.isLessThanOrEqualTo(20),
								),
							),
						),
						cursor: Schema.optionalKey(NonEmptyText),
					}),
				}),
				stored({ kind: Schema.Literal("sources"), includeHealth: Schema.Boolean }),
				stored({ kind: Schema.Literal("seat") }),
			]),
		}),
		result: stored({ value: Schema.Json }),
	},
	"account.chief.apply": {
		kind: "request",
		mutation: true,
		params: stored({
			causeTrace: Schema.optionalKey(TraceParent),
			taskId: Schema.String,
			toolCallId: Schema.String,
			action: Schema.Union([
				stored({
					kind: Schema.Literal("apply"),
					input: args({
						op: NonEmptyText,
						args: Schema.Record(Schema.String, Schema.Json),
						expected: Schema.optionalKey(
							Schema.Array(args({ table: NonEmptyText, id: NonEmptyText, version: NonNegInt })),
						),
						project: Schema.optionalKey(TrimmedText),
					}),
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
					ownerEntry: Schema.optionalKey(NonEmptyText),
					ownerChannel: Schema.optionalKey(Schema.Literal(true)),
				}),
				stored({
					kind: Schema.Literal("errand"),
					input: args({
						kind: Schema.Literals(["research", "triage", "transaction"]),
						title: NonEmptyText,
						instructions: Schema.String.pipe(
							Schema.check(
								Schema.isMinLength(1),
								Schema.makeFilter((value) => [...value].length <= 4000),
							),
						),
						owner_quote: Schema.optionalKey(Schema.String),
						facts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
						inputs: Schema.optionalKey(
							Schema.Array(Schema.String.pipe(Schema.check(Schema.isStartingWith("hudson://")))),
						),
						access: OptionalAccess,
						result_schema: Schema.Union([
							Schema.Boolean,
							Schema.Record(Schema.String, Schema.Json),
						]),
						model_class: Schema.optionalKey(Schema.Literals(["deep", "standard", "utility"])),
						harness: Schema.optionalKey(
							Schema.Literals(["native", "antigravity", "claude", "codex"]),
						),
						model: Schema.optionalKey(NonEmptyText),
						effort: Schema.optionalKey(NonEmptyText),
						limits: Schema.optionalKey(
							args({ wall_minutes: OptionalNonNegNum, tokens: Schema.optionalKey(NonNegInt) }),
						),
						owner_waiting: Schema.optionalKey(Schema.Boolean),
					}),
				}),
			]),
			requestId: UuidV7,
		}),
		result: stored({ value: Schema.Json }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
