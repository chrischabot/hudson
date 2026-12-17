import * as Schema from "effect/Schema";
import { NonNegInt } from "../fields.ts";
import { SandboxIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const CustodyStatus = stored({
	sandboxId: SandboxIdString,
	epoch: IntAboveZero,
	role: Schema.Literals(["active", "successor"]),
	state: Schema.Literals(["serving", "frozen", "retired"]),
	awaitingFirstRotation: Schema.Boolean,
	readyUntilMs: Schema.NullOr(NonNegInt),
	sessions: NonNegInt,
});

export const custodyContracts = {
	"inference.custody.status": { mutation: false, params: args({}), result: CustodyStatus },
	"inference.custody.freeze": { mutation: true, params: args({}), result: CustodyStatus },
	"inference.custody.adopt": {
		mutation: true,
		params: args({ epoch: IntAboveZero }),
		result: CustodyStatus,
	},
	"inference.custody.retire": {
		mutation: true,
		params: args({ successorEpoch: IntAboveZero }),
		result: CustodyStatus,
	},
	"inference.custody.unfreeze": {
		mutation: true,
		params: args({ successorEpoch: IntAboveZero }),
		result: CustodyStatus,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
