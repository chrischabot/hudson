import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

export const makeDeliveryHandlers = (deps: SspDeps): SspHandlers => {
	const { deliveries } = deps;
	return {
		"delivery.list": contracted(({ params }) =>
			Effect.gen(function* () {
				const { threadId, states, afterSeq, limit } = params as SspParams<"delivery.list">;
				const list = yield* deliveries
					.listForThread(threadId, {
						...(states !== undefined ? { states } : {}),
						...(afterSeq !== undefined ? { afterSeq } : {}),
						...(limit !== undefined ? { limit } : {}),
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { threadId, deliveries: list };
			}),
		),
	};
};
