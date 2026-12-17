import * as Schema from "effect/Schema";
import { CurrencyCode, NonNegInt } from "../fields.ts";
import {
	AccountIdString,
	InteractionIdString,
	ProjectIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

export const sandboxContracts = {
	"sandbox.budgetDecision": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			requestId: UuidV7,
			scope: Schema.Union([
				stored({ kind: Schema.Literal("thread"), id: ThreadIdString }),
				stored({ kind: Schema.Literal("project"), id: ProjectIdString }),
				stored({ kind: Schema.Literal("account"), id: AccountIdString }),
			]),
			period: Schema.Literals(["day", "month"]),
			activeSeconds: NonNegInt,
			estimatedMicro: NonNegInt,
			currency: CurrencyCode,
		}),
		result: stored({ interactionId: InteractionIdString }),
	},
	"sandbox.toolsBoundary": {
		kind: "request",
		mutation: true,
		feature: "tools-sandbox-boundary",
		params: stored({ requestId: UuidV7, placementEpoch: IntAboveZero, head: NonNegInt }),
		result: stored({}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
