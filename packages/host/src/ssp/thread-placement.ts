import {
	ThreadPlaceWithUndoParams,
	ThreadUndoPlacementParams,
} from "@hudson/protocol/ssp/placement";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { placeThreadWithUndo, undoThreadPlacement } from "../placement-undo.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

const decodePlaceParams = Schema.decodeUnknownSync(ThreadPlaceWithUndoParams);
const decodeUndoParams = Schema.decodeUnknownSync(ThreadUndoPlacementParams);

export const makeThreadPlacementHandlers = (deps: SspDeps): SspHandlers => ({
	"thread.placeWithUndo": contracted(({ params, nowMs }) =>
		Effect.gen(function* () {
			const decoded = yield* Effect.try({
				try: () => decodePlaceParams(params),
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
			return yield* placeThreadWithUndo(
				{ store: deps.store, publisher: deps.publisher, nowMs },
				{
					threadId: decoded.threadId,
					target: decoded.target,
					warpId: decoded.warpId,
					pinOrderKey: decoded.pinOrderKey,
					token: decoded.token,
				},
			);
		}),
	),
	"thread.undoPlacement": contracted(({ params, nowMs }) =>
		Effect.gen(function* () {
			const decoded = yield* Effect.try({
				try: () => decodeUndoParams(params),
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
			return yield* undoThreadPlacement(
				{ store: deps.store, publisher: deps.publisher, nowMs },
				{ undoToken: decoded.undoToken },
			);
		}),
	),
});
