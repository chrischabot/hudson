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
	"inference.custody.status": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: CustodyStatus,
	},
	"inference.custody.freeze": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({}),
		result: CustodyStatus,
	},
	"inference.custody.adopt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ epoch: IntAboveZero }),
		result: CustodyStatus,
	},
	"inference.custody.retire": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ successorEpoch: IntAboveZero }),
		result: CustodyStatus,
	},
	"inference.custody.unfreeze": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ successorEpoch: IntAboveZero }),
		result: CustodyStatus,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
