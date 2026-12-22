import * as Schema from "effect/Schema";
import { words } from "../decision-view.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { BoardChange, MarkBody, MarkId } from "../studio.ts";
import { ShownPicture } from "./inbox.ts";
import type { SspMethodContract } from "./primitives.ts";
import { ArtifactRef } from "./review.ts";

const Scope = Schema.Union([AccountIdString, ProjectIdString]);

const Mark = stored({
	markId: MarkId,
	mine: Schema.Boolean,
	body: MarkBody,
	artifact: Schema.NullOr(ArtifactRef),
	at: NonNegInt,
});
export type Mark = typeof Mark.Type;

const Study = stored({
	studyId: NonEmptyText,
	asked: NonEmptyText,
	state: Schema.Literals(["drawing", "ready", "failed"]),
	detail: Schema.String,
	digest: Schema.NullOr(NonEmptyText),
	model: Schema.NullOr(NonEmptyText),
	tokens: Schema.NullOr(NonNegInt),
	at: NonNegInt,
});

export const Sitting = stored({
	sittingId: NonEmptyText,
	threadId: ThreadIdString,
	scope: Scope,
	placeId: NonEmptyText,
	path: Schema.Array(NonEmptyText),
	goal: Schema.NullOr(Schema.String),
	who: stored({
		name: NonEmptyText,
		role: Schema.Literals(["contributor", "orchestrator"]),
		remembers: Schema.Boolean,
	}),
	marks: Schema.Array(Mark),
	canUndo: Schema.Boolean,
	canRedo: Schema.Boolean,
	picturesLeft: NonNegInt,
	studies: Schema.Array(Study),
	pictures: Schema.Array(ShownPicture),
	revision: NonNegInt,
});
export type Sitting = typeof Sitting.Type;

const One = stored({ sitting: Schema.NullOr(Sitting) });

export const studioContracts = {
	"studio.open": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			placeId: NonEmptyText,
			who: Schema.Literals(["contributor", "orchestrator"]),
		}),
		result: stored({ threadId: ThreadIdString }),
	},
	"studio.direct": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			placeId: NonEmptyText,
			goal: words(400),
			evidence: Schema.String.check(Schema.isMaxLength(200)),
		}),
		result: stored({ sent: Schema.Literal(true) }),
	},
	"studio.follow": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			placeId: NonEmptyText,
			missionId: NonEmptyText,
			question: words(800),
			dueMs: Schema.NullOr(NonNegInt),
		}),
		result: stored({ sent: Schema.Literal(true) }),
	},
	"studio.board": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadIdString }),
		result: One,
	},
	"studio.mark": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, change: BoardChange }),
		result: One,
	},
	"studio.allow": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			pictures: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })),
		}),
		result: One,
	},
} as const satisfies Record<string, SspMethodContract>;
