import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { HostIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

export const hostHistoryContracts = {
	"host.history.clear": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			confirm: Schema.Literal(true),
			scope: Schema.optionalKey(Schema.Literal("history")),
			clearMirrors: Schema.optionalKey(Schema.Boolean),
			vacuum: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			cleared: Schema.Literal(true),
			scope: Schema.Literal("history"),
			receiptId: NonEmptyText,
			clearedThreads: Schema.Array(Schema.String),
			preservedHostId: HostIdString,
			preservedDeviceCount: NonNegInt,
			clearedAtMs: NonNegInt,
			replayed: Schema.Boolean,
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
