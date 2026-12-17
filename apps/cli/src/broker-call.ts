import type { DaemonRuntimeOptions } from "@hudson/host/daemon";
import { HostCallError } from "@hudson/host/errors";
import type { BrokerMethod } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { receiveBrokerReply } from "./broker-reply.ts";

const hostCode = (code: string): HostCallError["code"] =>
	code === "not_found" || code === "conflict" || code === "invalid" || code === "too_large"
		? code
		: code === "denied"
			? "forbidden"
			: "unavailable";

export const connectReadyBroker = (socketPath: string) =>
	Effect.promise(() => import("@hudson/broker/transport")).pipe(
		Effect.flatMap(({ connectBrokerUnix }) => connectBrokerUnix(socketPath)),
		Effect.retry({
			schedule: Schedule.spaced("50 millis"),
			times: 300,
			while: ({ cause }) =>
				typeof cause === "object" &&
				cause !== null &&
				"code" in cause &&
				(cause.code === "ECONNREFUSED" || cause.code === "ENOENT"),
		}),
	);

export const hostBrokerCall: NonNullable<DaemonRuntimeOptions["brokerCall"]> = (request) =>
	Effect.scoped(
		Effect.gen(function* () {
			const client = yield* connectReadyBroker(request.socketPath);
			yield* client.hello(request.hello);
			const reply = yield* client.call(
				request.method as Exclude<BrokerMethod, "hello">,
				request.params,
				request.body !== undefined ? { body: request.body } : undefined,
			);
			return (yield* receiveBrokerReply(
				request.socketPath,
				request.hello.threadId,
				request.method,
				reply,
			)).result;
		}),
	).pipe(
		Effect.mapError(
			(fault) => new HostCallError({ code: hostCode(fault.code), message: fault.message }),
		),
	);
