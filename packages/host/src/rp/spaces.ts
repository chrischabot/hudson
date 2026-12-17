import { rpMethodTable } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { SpaceMethod } from "../spaces.ts";
import type { RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

export const makeSpacesHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const spaces = deps.spaces;
	const contract = rpMethodTable["spaces.agent"];
	if (!spaces || !contract) return {};
	return {
		"spaces.agent": (call) =>
			Effect.gen(function* () {
				const params = (yield* Schema.decodeUnknownEffect(
					contract.params as Schema.Decoder<unknown, never>,
				)(call.params).pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "invalid", message: error.message }),
					),
				)) as { threadId: string; method: SpaceMethod; input: unknown; requestId: string };
				if (params.threadId !== call.threadId)
					return yield* new HostCallError({
						code: "forbidden",
						message: "A runner reaches Spaces only for its own thread.",
					});
				return yield* spaces.call(params.method, params.input, params.requestId);
			}),
	};
};
