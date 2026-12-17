import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { EventGroupIdString, EventSourceIdString, UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { EventPolicySettings, IntAboveZero } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const eventsContracts = {
	"events.disposition.tool": {
		kind: "request",
		mutation: true,
		params: args({
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			call: Schema.Union([
				args({
					name: Schema.Literal("events_ack"),
					input: args({
						group_ids: Schema.Array(EventGroupIdString).pipe(Schema.check(Schema.isMinLength(1))),
						outcome: Schema.Literals(["handled", "no_action", "tracking"]),
						note: Schema.optionalKey(Schema.String),
					}),
				}),
				args({
					name: Schema.Literal("events_snooze"),
					input: args({
						group_ids: Schema.optionalKey(Schema.Array(EventGroupIdString)),
						match: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
						until: Schema.optionalKey(Schema.Union([NonNegInt, NonEmptyText])),
						for_minutes: Schema.optionalKey(IntAboveZero),
						wake_if: Schema.optionalKey(
							Schema.Union([
								Schema.Literals(["severity_rises", "never"]),
								args({ count_exceeds: NonNegInt }),
							]),
						),
					}),
				}),
				args({
					name: Schema.Literal("events_mute"),
					input: args({
						source_id: Schema.optionalKey(EventSourceIdString),
						match: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
						for_hours: Schema.optionalKey(
							Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
						),
						reason: NonEmptyText,
					}),
				}),
			]),
			requestId: UuidV7,
		}),
		result: stored({ value: Schema.Json }),
	},
	"events.source.tool": {
		kind: "request",
		mutation: true,
		params: args({
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			call: Schema.Union([
				args({
					name: Schema.Literal("events_subscribe"),
					input: args({
						provider: NonEmptyText,
						config: Schema.Record(Schema.String, Schema.Json),
					}),
				}),
				args({
					name: Schema.Literal("events_unsubscribe"),
					input: args({ source_id: EventSourceIdString }),
				}),
				args({
					name: Schema.Literal("events_record"),
					input: args({
						external_id: NonEmptyText,
						title: NonEmptyText,
						severity: Schema.optionalKey(Schema.Literals([1, 2, 3, 4, 5])),
						url: Schema.optionalKey(NonEmptyText),
						to: Schema.optionalKey(Schema.Literals(["self", "chief"])),
						kind: Schema.optionalKey(
							Schema.Literals([
								"observation",
								"project.blocked",
								"project.decision_needed",
								"project.incident",
								"project.milestone",
							]),
						),
					}),
				}),
				args({
					name: Schema.Literal("events_policy"),
					input: args({ set: Schema.optionalKey(EventPolicySettings) }),
				}),
			]),
			requestId: UuidV7,
		}),
		result: stored({ value: Schema.Json }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
