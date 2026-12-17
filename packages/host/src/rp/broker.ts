import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import type { RpDaemonDispatcherDeps, RpHandler, RpHandlers } from "./context.ts";

export const makeBrokerHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const brokerEnsure: RpHandler = ({ threadId, runnerInstanceId, placementEpoch }) =>
		Effect.gen(function* () {
			const effectiveThread = threadId || "host";
			const effectiveRunner = runnerInstanceId || deps.daemonInstanceId;
			const issued = yield* deps.broker
				.issueTicket({
					principal: threadId ? "runner" : "host",
					threadId: effectiveThread,
					runnerInstanceId: effectiveRunner,
					placementEpoch,
				})
				.pipe(Effect.mapError(mapStoreErr));
			return { ticket: issued.ticket, payload: issued.payload };
		});
	return {
		"broker.authorize": ({ threadId, runnerInstanceId, placementEpoch }) =>
			Effect.gen(function* () {
				return {
					allowed:
						!!threadId &&
						!!runnerInstanceId &&
						(yield* deps.broker.authorizeRunner(threadId, runnerInstanceId, placementEpoch)),
				};
			}),
		"broker.ensure": brokerEnsure,
	};
};
