import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, TraceParent } from "../fields.ts";
import { args, stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

export const telemetryContracts = {
	"telemetry.export.settings": {
		kind: "request",
		mutation: false,
		params: args({}),
		result: stored({
			capture: Schema.Union([
				Schema.Literal("NO_CONTENT"),
				Schema.Literal("SPAN_ONLY"),
				Schema.Literal("EVENT_ONLY"),
				Schema.Literal("SPAN_AND_EVENT"),
			]),
		}),
	},
	"telemetry.export.content": {
		kind: "request",
		mutation: false,
		params: args({
			kind: Schema.Union([
				Schema.Literal("input"),
				Schema.Literal("output"),
				Schema.Literal("tool_arguments"),
				Schema.Literal("tool_result"),
			]),
			traceparent: TraceParent,
		}),
		result: stored({}),
	},
	"diagnostics.ring": {
		kind: "request",
		mutation: false,
		params: args({}),
		result: stored({ available: Schema.Boolean }),
	},
	"diagnostics.thread": {
		kind: "request",
		mutation: false,
		params: Schema.Union([
			args({ kind: Schema.Literal("meta") }),
			args({ kind: Schema.Literal("offer") }),
			args({
				kind: Schema.Literal("page"),
				title: NonEmptyText,
				after: NonNegInt,
				through: Schema.optionalKey(NonNegInt),
			}),
		]),
		result: stored({ kind: Schema.Literals(["meta", "offer", "page"]) }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
