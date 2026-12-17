import * as Schema from "effect/Schema";

import { ThreadIdString, UuidV7 } from "../ids.ts";
import { stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

export const studioRpContracts = {
	"studio.agent": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			tool: Schema.Literals(["board_read", "board_edit", "picture_make"]),
			input: Schema.Record(Schema.String, Schema.Unknown),
			requestId: UuidV7,
		}),
		result: Schema.Unknown,
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
