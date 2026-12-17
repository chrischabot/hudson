import { rpMethodTable } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import type { Studio } from "../studio.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

export const makeStudioHandlers = ({ studio }: RpDaemonDispatcherDeps): RpHandlers => {
	if (!studio || !rpMethodTable["studio.agent"]) return {};
	return {
		"studio.agent": (call) =>
			Effect.gen(function* () {
				const params = (yield* decodeRpParams("studio.agent", call.params)) as {
					readonly threadId: string;
					readonly tool: Parameters<Studio["agent"]>[1];
					readonly input: unknown;
					readonly requestId: string;
				};
				if (params.threadId !== call.threadId)
					return yield* new HostCallError({
						code: "forbidden",
						message: "A conversation reaches only its own board.",
					});
				return {
					...(yield* studio.agent(params.threadId, params.tool, params.input, params.requestId)),
				};
			}),
	};
};
