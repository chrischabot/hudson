import * as Schema from "effect/Schema";
import { InstructionWords } from "../decision-view.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const Scope = Schema.Union([AccountIdString, ProjectIdString]);
const Id = NonEmptyText.check(Schema.isMaxLength(128));

const Instruction = stored({
	instructionId: Id,
	version: NonNegInt,
	...InstructionWords.fields,
	untilName: Schema.NullOr(Schema.String),
	active: Schema.Boolean,
	at: NonNegInt,
	uses: Schema.Array(
		stored({
			decisionId: Id,
			question: NonEmptyText,
			answer: Schema.String,
			refused: Schema.Boolean,
			at: NonNegInt,
		}),
	),
});
export type Instruction = typeof Instruction.Type;

const All = stored({
	instructions: Schema.Array(Instruction),
	missions: Schema.Array(stored({ missionId: Id, title: NonEmptyText })),
});

export const instructionContracts = {
	"instruction.list": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Scope }),
		result: All,
	},
	"instruction.save": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			instructionId: Schema.NullOr(Id),
			version: NonNegInt,
			body: InstructionWords,
		}),
		result: All,
	},
	"instruction.end": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Scope, instructionId: Id }),
		result: All,
	},
	"instruction.refuse": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Scope, decisionId: Id }),
		result: All,
	},
} as const satisfies Record<string, SspMethodContract>;
