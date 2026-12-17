import { makeExecutiveConnectors } from "@hudson/broker/executive-connectors/configured";
import { hostBrokerCall } from "@hudson/cli/broker-call";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { readUplinkConfig } from "@hudson/host/enrollment";
import { resolveHostLayout } from "@hudson/host/layout";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const root = process.argv[2];
const endpoint = process.argv[3];
const imsgDirectory = process.argv[4] || undefined;
if (!root || !endpoint || new URL(endpoint).hostname !== "127.0.0.1")
	throw new Error("Expected a temporary host and loopback inference endpoint");
const uplink = readUplinkConfig(resolveHostLayout(root));
if (uplink && !["127.0.0.1", "localhost"].includes(new URL(uplink.controlOrigin).hostname))
	throw new Error("Expected a loopback control plane");
let elapsedMs = Number(process.env.HUDSON_CHANNEL_CLOCK_OFFSET_MS ?? "0");
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + elapsedMs;

await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const runtime = yield* startDaemonRuntime({
				homePath: root,
				...(uplink
					? {
							edgeUplink: {
								controlOrigin: uplink.controlOrigin,
								accountId: uplink.accountId,
								hostPrincipalId: uplink.hostPrincipalId,
							},
						}
					: {}),
				executiveConnectors: makeExecutiveConnectors(root),
				brokerCall: hostBrokerCall,
				harnessDiscoveryOptions: {
					lookupExecutable: (name) =>
						name === "codex"
							? new URL("../../executive/fixtures/codex-app-server.ts", import.meta.url).pathname
							: null,
					probeSubscriptionAuth: (name) => name === "codex",
				},
				runnerExecutableArgs: [new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname],
				inferenceBaseURL: endpoint,
				channels: {
					sweepIntervalMs: 100,
					telegramPollTimeoutSec: 1,
					...(process.env.HUDSON_APP_ORIGIN ? { appOrigin: process.env.HUDSON_APP_ORIGIN } : {}),
					...(imsgDirectory
						? {
								imsgCommand: [
									process.execPath,
									new URL("./imsg-double.ts", import.meta.url).pathname,
									imsgDirectory,
								],
							}
						: {}),
				},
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
			process.on("message", (msg: unknown) => {
				const advance = Schema.decodeUnknownOption(
					Schema.Struct({ id: Schema.String, advanceMs: Schema.Int }),
				)(msg);
				if (advance._tag === "Some") {
					elapsedMs += advance.value.advanceMs;
					process.send?.({ id: advance.value.id, result: { elapsedMs } });
					return;
				}
				const notice = Schema.decodeUnknownOption(
					Schema.Struct({
						id: Schema.String,
						notify: Schema.Struct({
							threadId: Schema.String,
							noticeId: Schema.String,
							urgency: Schema.Literals(["routine", "important", "urgent"]),
							markdown: Schema.String,
							foldKey: Schema.optionalKey(Schema.String),
						}),
					}),
				)(msg);
				if (notice._tag === "None") return;
				void Effect.runPromise(runtime.channels.notify(notice.value.notify)).then(
					(result) => process.send?.({ id: notice.value.id, result }),
					(error) => process.send?.({ id: notice.value.id, error: String(error) }),
				);
			});
			yield* Effect.promise(() => new Promise<void>((resolve) => process.once("SIGTERM", resolve)));
			yield* runtime.shutdown("stop");
		}),
	),
);

if (process.connected) process.disconnect?.();
