import * as Schema from "effect/Schema";
import { words } from "../decision-view.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";
import { ArtifactRef } from "./review.ts";

const Scope = Schema.Union([AccountIdString, ProjectIdString]);
const Id = NonEmptyText.check(Schema.isMaxLength(80));
const Body = Schema.String.check(Schema.isMaxLength(16_000));

const DocumentBlock = stored({
	blockId: Id,
	text: Schema.String,
	saved: Schema.NullOr(Schema.String),
	theirs: Schema.NullOr(Schema.String),
});
export type DocumentBlock = typeof DocumentBlock.Type;

const DocumentEdit = stored({
	editId: Id,
	find: NonEmptyText,
	replace: Schema.String,
	why: Schema.String,
	state: Schema.Literals(["open", "taken", "left", "stale"]),
});
export type DocumentEdit = typeof DocumentEdit.Type;

const DocumentTrial = stored({
	digest: NonEmptyText,
	label: NonEmptyText,
	artifact: Schema.NullOr(ArtifactRef),
	current: Schema.Boolean,
	at: NonNegInt,
});
export type DocumentTrial = typeof DocumentTrial.Type;

const DocumentPassage = stored({
	passageId: Id,
	blockId: Schema.NullOr(Id),
	text: NonEmptyText,
	asked: NonEmptyText,
	edits: Schema.Array(DocumentEdit),
	trials: Schema.Array(DocumentTrial),
	at: NonNegInt,
});
export type DocumentPassage = typeof DocumentPassage.Type;

const DocumentVersion = stored({
	version: NonNegInt,
	by: Schema.Literals(["you", "manager"]),
	why: Schema.String,
	at: NonNegInt,
});

export const WorkingDocument = stored({
	scope: Scope,
	projectName: NonEmptyText,
	version: NonNegInt,
	blocks: Schema.Array(DocumentBlock),
	changed: Schema.Boolean,
	canUndo: Schema.Boolean,
	canRedo: Schema.Boolean,
	passages: Schema.Array(DocumentPassage),
	versions: Schema.Array(DocumentVersion),
	revision: NonNegInt,
});
export type WorkingDocument = typeof WorkingDocument.Type;

export const DocumentChange = Schema.Union([
	Schema.Struct({ do: Schema.Literal("write"), blockId: Id, was: Schema.String, text: Body }),
	Schema.Struct({ do: Schema.Literal("add"), after: Schema.NullOr(Id), text: Body }),
	Schema.Struct({ do: Schema.Literal("take"), editId: Id }),
	Schema.Struct({ do: Schema.Literal("leave"), editId: Id }),
	Schema.Struct({
		do: Schema.Literal("settle"),
		blockId: Id,
		keep: Schema.Literals(["mine", "theirs"]),
	}),
	Schema.Struct({ do: Schema.Literal("discard") }),
	Schema.Struct({ do: Schema.Literal("restore"), version: NonNegInt }),
	Schema.Struct({ do: Schema.Literal("undo") }),
	Schema.Struct({ do: Schema.Literal("redo") }),
]);
export type DocumentChange = typeof DocumentChange.Type;

const One = stored({ document: Schema.NullOr(WorkingDocument) });

export const documentContracts = {
	"document.open": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Scope }),
		result: One,
	},
	"document.change": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Scope, change: DocumentChange }),
		result: One,
	},
	"document.save": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			version: NonNegInt,
			why: Schema.String.check(Schema.isMaxLength(300)),
		}),
		result: One,
	},
	"document.ask": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			blockId: Id,
			text: words(4_000),
			asked: words(4_000),
			kind: Schema.Literals(["ask", "try"]),
		}),
		result: stored({ passageId: Id, threadId: ThreadIdString }),
	},
} as const satisfies Record<string, SspMethodContract>;
