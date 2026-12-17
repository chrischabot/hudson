import * as Schema from "effect/Schema";
import { InteractionIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

const InteractionRequestStatus = Schema.Literals(["open", "cancelled", "expired"]);

export const interactionContracts = {
	"interaction.status": {
		kind: "request",
		mutation: false,
		params: args({ interactionId: Schema.String.check(Schema.isMinLength(1)) }),
		result: stored({
			status: Schema.Literals(["open", "answered", "expired", "cancelled"]),
			resolution: Schema.optionalKey(Schema.Json),
		}),
	},
	"interaction.request": {
		kind: "request",
		mutation: true,
		params: stored({
			interaction: stored({
				id: InteractionIdString,
				threadId: ThreadIdString,
				status: InteractionRequestStatus,
				payload: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
			}),
		}),
		result: stored({ interactionId: InteractionIdString, status: InteractionRequestStatus }),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
