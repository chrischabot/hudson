import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { ThreadRefString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

export const PLACEMENT_UNDO_WINDOW_MS = 5 * 60 * 1000;

const ThreadPlacementTargetSchema = Schema.Literals(["active", "backlog", "retired"]);
export type ThreadPlacementTarget = typeof ThreadPlacementTargetSchema.Type;

export const ThreadPlaceWithUndoParams = args({
	threadId: ThreadRefString,
	target: ThreadPlacementTargetSchema,
	warpId: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	pinOrderKey: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	token: Schema.optionalKey(NonEmptyText),
});
export type ThreadPlaceWithUndoParams = typeof ThreadPlaceWithUndoParams.Type;

export const ThreadPlaceWithUndoResult = stored({
	threadId: ThreadRefString,
	placement: ThreadPlacementTargetSchema,
	previousPlacement: ThreadPlacementTargetSchema,
	lifecycle: Schema.Literals(["live", "archived"]),
	warpId: Schema.NullOr(Schema.String),
	pinOrderKey: Schema.NullOr(Schema.String),
	undoToken: NonEmptyText,
	expiresAtMs: NonNegInt,
	windowMs: NonNegInt,
});
export type ThreadPlaceWithUndoResult = typeof ThreadPlaceWithUndoResult.Type;

export const ThreadUndoPlacementParams = args({
	undoToken: NonEmptyText,
});
export type ThreadUndoPlacementParams = typeof ThreadUndoPlacementParams.Type;

export const ThreadUndoPlacementResult = stored({
	threadId: ThreadRefString,
	restoredPlacement: ThreadPlacementTargetSchema,
	lifecycle: Schema.Literals(["live", "archived"]),
	warpId: Schema.NullOr(Schema.String),
	pinOrderKey: Schema.NullOr(Schema.String),
	undoToken: NonEmptyText,
});
export type ThreadUndoPlacementResult = typeof ThreadUndoPlacementResult.Type;

export const placementContracts = {
	"thread.placeWithUndo": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadPlaceWithUndoParams,
		result: ThreadPlaceWithUndoResult,
	},
	"thread.undoPlacement": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadUndoPlacementParams,
		result: ThreadUndoPlacementResult,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
