import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { SspDeps } from "./context.ts";

export const ownerBrokerCall = (
	deps: SspDeps,
	method: string,
	params: Record<string, unknown>,
	body?: Uint8Array<ArrayBuffer>,
) =>
	Effect.gen(function* () {
		const call = deps.options.brokerCall;
		if (!call)
			return yield* new HostCallError({
				code: "unavailable",
				message: "This daemon was started without a broker client, so it cannot reach the broker.",
			});
		const { socketPath } = yield* deps.broker.ensureRunning().pipe(Effect.mapError(mapStoreErr));
		const { ticket, payload } = yield* deps.broker
			.issueTicket({
				threadId: "host",
				runnerInstanceId: deps.daemonInstanceId,
				placementEpoch: 0,
				principal: "host",
			})
			.pipe(
				Effect.mapError((error) => (error instanceof HostCallError ? error : mapStoreErr(error))),
			);
		return asRecord(
			yield* call({
				socketPath,
				hello: {
					ticket,
					threadId: payload.threadId,
					runnerInstanceId: payload.runnerInstanceId,
					placementEpoch: 0,
				},
				method,
				params,
				...(body !== undefined ? { body } : {}),
			}),
		);
	});
