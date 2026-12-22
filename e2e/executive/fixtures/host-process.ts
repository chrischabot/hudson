import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { hostBrokerCall } from "@hudson/cli/broker-call";
import { startExecutiveConnectors } from "@hudson/cli/host-coverage";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { defaultProcessSpawner } from "@hudson/host/runners";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { recordTrace } from "../driver/trace.ts";
import { installMissionLatch, observePhase } from "./mission-latch.ts";

const root = process.argv[2];
const endpoint = process.argv[3];
if (!root || !endpoint || new URL(endpoint).hostname !== "127.0.0.1")
	throw new Error("Expected a temporary host and loopback inference endpoint");
const agentBin = process.env.HUDSON_FIXTURE_AGENTS;
const edge = process.argv[5]
	? Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({
					origin: Schema.String,
					account: Schema.String,
					binding: Schema.optionalKey(Schema.String),
				}),
			),
		)(process.argv[5])
	: undefined;
if (edge && !["127.0.0.1", "localhost"].includes(new URL(edge.origin).hostname))
	throw new Error("Expected a loopback carrier endpoint");
installMissionLatch(root);
let elapsedMs = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + elapsedMs;
if (process.env.HUDSON_EXECUTIVE_TRACE_DIR) {
	for (const key of ["hudson.rp.request", "hudson.mission.phase", "hudson.home.receipt"])
		observePhase(key, (event) => recordTrace(key, event as Record<string, unknown>));
}
let parentDisconnected = false;
process.once("disconnect", () => {
	parentDisconnected = true;
});
await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const runtime = yield* startDaemonRuntime({
				homePath: root,
				...(process.env.HUDSON_FIXTURE_LOCAL_WEB === "1"
					? {
							brokerExecutable: new URL("../../broker/fixtures/local-web.ts", import.meta.url)
								.pathname,
						}
					: {}),
				...(process.env.HUDSON_EXECUTIVE_MANAGE_ROOMS
					? {
							rooms: (yield* Effect.promise(
								() => import("@hudson/web/room-supervisor"),
							)).roomSupervisor(root),
						}
					: {}),
				executiveConnectors: yield* startExecutiveConnectors(
					root,
					edge?.account,
					...(process.env.HUDSON_CONNECTOR_REFRESH_MS
						? [Number(process.env.HUDSON_CONNECTOR_REFRESH_MS)]
						: []),
				),
				brokerCall: hostBrokerCall,
				...(process.env.HUDSON_FIXTURE_REVIEW_RELAY
					? {
							sharedReview: {
								relay: process.env.HUDSON_FIXTURE_REVIEW_RELAY,
								invites: !existsSync(join(root, "invites-paused")),
							},
						}
					: {}),
				...(edge
					? {
							sourceRenewalIntervalMs: 500,
							edgeUplink: {
								controlOrigin: edge.origin,
								accountId: edge.account,
								channelBindingIds: edge.binding ? [edge.binding] : [],
								pollIntervalMs: 100,
								flushChannelOffers: true,
							},
						}
					: {}),
				harnessDiscoveryOptions: agentBin
					? {
							env: { PATH: `${agentBin}:/usr/bin:/bin`, HOME: root, LANG: "C" },
							lookupExecutable: (name) => {
								const path = join(agentBin, name);
								return existsSync(path) ? path : null;
							},
						}
					: {
							lookupExecutable: (name) =>
								name === "codex"
									? new URL("./codex-app-server.ts", import.meta.url).pathname
									: null,
							probeSubscriptionAuth: (name) => name === "codex",
						},
				spawner: (spec) =>
					defaultProcessSpawner(
						spec.args.includes("--role=broker")
							? { ...spec, env: { ...spec.env, TMPDIR: root } }
							: spec,
					).pipe(
						Effect.tap((handle) =>
							Effect.sync(() => {
								process.send?.({ childPid: handle.pid });
								void handle.exited.then((code) => {
									const observed = {
										pid: handle.pid,
										runnerInstanceId: spec.env.HUDSON_RUNNER_INSTANCE,
										signal: handle.exitSignal?.(),
										thread: spec.env.HUDSON_THREAD_ID,
										code,
									};
									recordTrace("runner.exit", {
										...observed,
										diagnostic: handle.stderrTail().slice(-1200),
									});
									appendFileSync(
										join(root, "child-exits.jsonl"),
										`${JSON.stringify({ ...observed, stderr: handle.stderrTail() })}\n`,
										{ mode: 0o600 },
									);
								});
							}),
						),
					),
				...(process.env.HUDSON_FIXTURE_RUNNER
					? { runnerExecutable: process.env.HUDSON_FIXTURE_RUNNER, runnerExecutableArgs: [] }
					: {
							runnerExecutableArgs: [
								"--preload",
								new URL("./mission-latch.ts", import.meta.url).pathname,
								new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
							],
						}),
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
			process.on("message", (msg: unknown) => {
				const advance = Schema.decodeUnknownOption(
					Schema.Struct({
						id: Schema.String,
						advanceMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 366 * 86400000 })),
					}),
				)(msg);
				if (advance._tag === "Some") {
					elapsedMs += advance.value.advanceMs;
					runtime.wakeTimers?.();
					process.send?.({ id: advance.value.id, result: { allowed: true } });
					return;
				}
				const rpCall = Schema.decodeUnknownOption(
					Schema.Struct({
						id: Schema.String,
						thread: Schema.String,
						rp: Schema.Struct({
							method: Schema.String,
							params: Schema.Record(Schema.String, Schema.Unknown),
						}),
					}),
				)(msg);
				if (rpCall._tag === "Some") {
					const { id, thread, rp } = rpCall.value;
					void Effect.runPromise(
						runtime.rpListener.callRunner(thread, rp.method, rp.params, { timeoutMs: 10_000 }).pipe(
							Effect.match({
								onSuccess: ({ result }) => ({ allowed: true, result }),
								onFailure: (error) => ({
									allowed: false,
									code: error.code,
									message: error.message,
								}),
							}),
						),
					).then((result) => process.send?.({ id, result }));
					return;
				}
				const probe = Schema.decodeUnknownOption(
					Schema.Struct({
						id: Schema.String,
						thread: Schema.String,
						workspace: Schema.optionalKey(Schema.Boolean),
						fence: Schema.optionalKey(
							Schema.Struct({ through: Schema.Int, ticket: Schema.String }),
						),
					}),
				)(msg);
				if (probe._tag === "None") return;
				void Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* runtime.runners.getActiveRunner(probe.value.thread);
						if (!runner) return { allowed: false };
						if (probe.value.fence) {
							yield* runtime.runners.fenceThread(probe.value.thread, probe.value.fence.through);
							yield* runtime.broker.invalidateThread(probe.value.thread, probe.value.fence.through);
							return { allowed: !!(yield* runtime.broker.verifyTicket(probe.value.fence.ticket)) };
						}
						const identity = {
							threadId: runner.thread_id,
							runnerInstanceId: runner.runner_instance_id,
							placementEpoch: runner.placement_epoch,
						};
						if (probe.value.workspace) {
							return {
								allowed: true,
								...((yield* runtime.rpListener.callRunner(probe.value.thread, "workspace.open", {}))
									.result as object),
							};
						}
						const issued = yield* runtime.broker.issueTicket(identity).pipe(Effect.option);
						return issued._tag === "None"
							? { allowed: false }
							: {
									allowed: true,
									ticket: issued.value.ticket,
									pid: runner.pid,
									writer: runner.writer_epoch,
									...identity,
								};
					}),
				).then(
					(result) => process.send?.({ id: probe.value.id, result }),
					() => process.send?.({ id: probe.value.id, result: { allowed: false } }),
				);
			});
			const tier = process.argv[4];
			if (tier === "socket") {
				for (const capability of ["webSocket", "previousResponseId"] as const)
					yield* runtime.inference.catalogue.recordQualification("gpt-5.2-pro", {
						profileId: Schema.decodeUnknownSync(InferenceProfileId)(
							"prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
						),
						questionId: 14,
						provenance: "probe",
						observedAtMs: Date.now(),
						expiresAtMs: Date.now() + 300000,
						capability,
						setting: "yes",
						detail: "Local Responses socket.",
					});
			}
			if (tier === "30m" || tier === "12h" || tier === "hosted") {
				for (const model of tier === "hosted"
					? ["gpt-5.2-codex", "gpt-5.2-pro"]
					: ["gpt-5.2-codex"])
					yield* runtime.inference.catalogue.recordQualification(model, {
						profileId: Schema.decodeUnknownSync(InferenceProfileId)(
							"prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
						),
						questionId: tier === "hosted" ? 12 : 5,
						provenance: "probe",
						observedAtMs: Date.now(),
						expiresAtMs: Date.now() + 300000,
						capability:
							tier === "hosted"
								? "hostedTools"
								: tier === "30m"
									? "promptCacheOptionsTtl"
									: "promptCacheNestedTtl12h",
						setting: "yes",
						detail: "Seeded offline catalogue snapshot.",
					});
			}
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
