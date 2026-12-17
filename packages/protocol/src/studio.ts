import * as Schema from "effect/Schema";
import { words } from "./decision-view.ts";
import { Sha256Digest } from "./executive-connectors.ts";
import { PictureKind } from "./leading.ts";

const Share = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }));
export const MarkId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/u));

export const MarkBody = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("picture"),
		digest: Sha256Digest,
		label: words(80),
		picture: PictureKind,
		at: Schema.optionalKey(Schema.Finite),
	}),
	Schema.Struct({
		kind: Schema.Literal("note"),
		on: Schema.NullOr(MarkId),
		detail: Schema.String.check(Schema.isMaxLength(200)),
		spot: Schema.NullOr(Schema.Struct({ x: Share, y: Share })),
		text: words(1000),
	}),
	Schema.Struct({
		kind: Schema.Literal("line"),
		on: MarkId,
		points: Schema.Array(Schema.Tuple([Share, Share])).check(
			Schema.isMinLength(2),
			Schema.isMaxLength(400),
		),
	}),
]);
export type MarkBody = typeof MarkBody.Type;

export const BoardChange = Schema.Union([
	Schema.Struct({ do: Schema.Literal("add"), markId: MarkId, body: MarkBody }),
	Schema.Struct({
		do: Schema.Literal("move"),
		markId: MarkId,
		before: Schema.NullOr(MarkId),
	}),
	Schema.Struct({ do: Schema.Literal("remove"), markId: MarkId }),
	Schema.Struct({ do: Schema.Literal("undo") }),
	Schema.Struct({ do: Schema.Literal("redo") }),
]);
export type BoardChange = typeof BoardChange.Type;
