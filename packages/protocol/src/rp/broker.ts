import * as Schema from "effect/Schema";
import { NonEmptyText } from "../fields.ts";
import { stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

export const brokerContracts = {
	"broker.authorize": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({ allowed: Schema.Boolean }),
	},
	"broker.ensure": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({ ticket: NonEmptyText }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
