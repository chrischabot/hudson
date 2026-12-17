import { startDaemonRuntime } from "@hudson/host/daemon";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

const root = process.argv[2];
const endpoint = process.argv[3];
if (!root || !endpoint || new URL(endpoint).hostname !== "127.0.0.1")
	throw new Error("Expected a temporary host and loopback inference endpoint");
let parentDisconnected = false;
process.once("disconnect", () => {
	parentDisconnected = true;
});
await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const runtime = yield* startDaemonRuntime({
				homePath: root,
				runnerExecutableArgs: [new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname],
				inferenceBaseURL: endpoint,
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
			});
			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						if (parentDisconnected || (typeof process.send === "function" && !process.connected)) {
							resolve();
							return;
						}
						let settled = false;
						const finish = () => {
							if (settled) return;
							settled = true;
							process.off("SIGTERM", finish);
							process.off("SIGINT", finish);
							process.off("disconnect", finish);
							resolve();
						};
						process.once("SIGTERM", finish);
						process.once("SIGINT", finish);
						process.once("disconnect", finish);
					}),
			);
			yield* runtime.shutdown("stop");
		}),
	),
);

if (process.connected) process.disconnect?.();
