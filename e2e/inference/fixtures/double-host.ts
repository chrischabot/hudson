import { executiveEvaluationContract } from "@hudson/agent/evaluation";
import { hostBrokerCall } from "@hudson/cli/broker-call";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { readUplinkConfig } from "@hudson/host/enrollment";
import { resolveHostLayout } from "@hudson/host/layout";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { throughDouble } from "./openai-double.ts";

const homePath = process.argv[2];
const double = process.env.HUDSON_OPENAI_DOUBLE;
if (!homePath || !double) throw new Error("Expected a Home and the sign-in double origin");
if (new URL(double).hostname !== "127.0.0.1") throw new Error("Expected a loopback double");
const localFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: RequestInfo | URL, init?: RequestInit) => {
		const target = input instanceof Request ? input.url : String(input);
		const routed = throughDouble(double, target);
		if (routed === null && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/u.test(target))
			return Promise.reject(new Error(`Refused non-loopback request to ${target}`));
		return localFetch(routed ?? input, init);
	},
	{ preconnect: () => {} },
);
const doubleOrigin = double;
const responses = process.env.HUDSON_TEST_RESPONSES;
if (responses && new URL(responses).hostname !== "127.0.0.1")
	throw new Error("Expected loopback Responses server");
globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
	construct(target, [url, options]) {
		const routed = throughDouble(doubleOrigin, String(url).replace(/^ws/u, "http"));
		if (routed !== null)
			return Reflect.construct(target, [routed.href.replace(/^http/u, "ws"), options]);
		if (/^wss?:\/\/(127\.0\.0\.1|localhost)[:/]/u.test(String(url)))
			return Reflect.construct(target, [url, options]);
		throw new Error(`Refused non-loopback WebSocket to ${String(url)}`);
	},
});
await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const uplink = readUplinkConfig(resolveHostLayout(homePath));
			const daemon = yield* startDaemonRuntime({
				homePath,
				brokerCall: hostBrokerCall,
				...(responses
					? {
							inferenceBaseURL: responses,
							runnerExecutableArgs: [
								new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
							],
							loopbackCatalogueCredential: () =>
								Effect.succeed({ accessToken: "local-executive-fixture" }),
							inferenceCredentials: {
								token: (request) =>
									Effect.succeed({
										profileId: request.binding.profileId,
										accessToken: Redacted.make("local-executive-fixture"),
										tokenId: "0000000000000001",
										generation: 1,
										shortGrant: false,
										expiresAtMs: Date.now() + 3600000,
									}),
							},
						}
					: {}),
				evaluationContract: executiveEvaluationContract,
				...(uplink !== undefined
					? {
							edgeUplink: {
								controlOrigin: uplink.controlOrigin,
								accountId: uplink.accountId,
								hostPrincipalId: uplink.hostPrincipalId,
							},
						}
					: {}),
			});
			yield* Effect.promise(() => new Promise<void>((resolve) => process.once("SIGTERM", resolve)));
			yield* daemon.shutdown("stop");
		}),
	),
);
