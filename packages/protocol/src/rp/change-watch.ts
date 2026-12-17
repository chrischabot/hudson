import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const changeWatchContracts = {
	"changeWatch.register": {
		kind: "request",
		mutation: true,
		params: args({
			conversationId: IntAboveZero,
			repositoryId: NonEmptyText,
			number: IntAboveZero,
			requestId: UuidV7,
			generation: NonNegInt,
			active: Schema.Boolean,
		}),
		result: stored({ active: Schema.Boolean }),
	},
	"changeWatch.sweep": {
		kind: "request",
		mutation: true,
		params: args({
			conversationId: IntAboveZero,
			repositoryId: NonEmptyText,
			number: IntAboveZero,
			requestId: UuidV7,
		}),
		result: stored({ active: Schema.Boolean }),
	},
	"changeWatch.input": {
		kind: "request",
		mutation: true,
		params: args({
			conversationId: IntAboveZero,
			repositoryId: NonEmptyText,
			number: IntAboveZero,
			requestId: UuidV7,
			text: NonEmptyText,
		}),
		result: stored({ active: Schema.Boolean }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
