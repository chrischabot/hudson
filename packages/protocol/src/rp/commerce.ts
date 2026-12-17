import * as Schema from "effect/Schema";
import { UuidV7 } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { DirectoryProfile, IntAboveZero } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const commerceContracts = {
	"commerce.cart.undo.inspect": {
		kind: "request",
		mutation: false,
		params: stored({ conversationId: IntAboveZero, runStart: IntAboveZero, entryId: IntAboveZero }),
		result: stored({ available: Schema.Boolean }),
	},
	"commerce.cart.undo.apply": {
		kind: "request",
		mutation: true,
		params: stored({
			conversationId: IntAboveZero,
			runStart: IntAboveZero,
			entryId: IntAboveZero,
			requestId: UuidV7,
		}),
		result: stored({
			conversationId: IntAboveZero,
			runStart: IntAboveZero,
			entryId: IntAboveZero,
			requestId: UuidV7,
			applied: Schema.Literal(true),
		}),
	},
	"commerce.handoff.put": {
		kind: "request",
		mutation: true,
		params: stored({
			handoffId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_:-]{1,256}$/u))),
			requestId: UuidV7,
		}),
		result: stored({
			handoffId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_:-]{1,256}$/u))),
		}),
	},
	"commerce.identity.get": {
		kind: "request",
		mutation: false,
		params: args({}),
		result: DirectoryProfile,
	},
	"commerce.identity.sign": {
		kind: "request",
		mutation: false,
		params: args({}),
		result: stored({
			signature: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u))),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
