import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { makeAgentConnections } from "../agent-connections.ts";
import type { OrchestrationBridgeService } from "../bridges.ts";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { hasCodexBroker } from "../harness-auth.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostInference } from "../inference.ts";
import type { HostLayout } from "../layout.ts";
import { makeHostMissions } from "../mission-runtime.ts";
import type { RpSocketListenerHandle } from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { DaemonLateBindings, DaemonRuntimeOptions, LocalRequestBuilder } from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

export function startDaemonMissions({
	awaitRunner,
	identity,
	identityFactory,
	inference,
	late,
	layout,
	localCall,
	options,
	orchestration,
	scheduler,
	store,
	version,
	wakes,
}: {
	readonly awaitRunner: (
		thread: string,
		present: boolean,
	) => Effect.Effect<ReturnType<RpSocketListenerHandle["getConnectionForThread"]>>;
	readonly identity: HostIdentityRecord;
	readonly identityFactory: IdentityFactoryService;
	readonly inference: HostInference;
	readonly late: DaemonLateBindings;
	readonly layout: HostLayout;
	readonly localCall: (
		...args: Parameters<LocalRequestBuilder>
	) => ReturnType<DaemonLateBindings["dispatchSspCall"]>;
	readonly options: DaemonRuntimeOptions;
	readonly orchestration: OrchestrationBridgeService;
	readonly scheduler: HostSchedulerService;
	readonly store: HostStoreWorkerService;
	readonly version: string;
	readonly wakes: DaemonWakes;
}) {
	return Effect.gen(function* () {
		const agents = makeAgentConnections({
			home: layout.home,
			hostId: identity.hostId,
			store,
			options: options.harnessDiscoveryOptions,
			codexBroker: hasCodexBroker({ inference, store }),
		});
		const missions = yield* makeHostMissions(
			layout,
			identity,
			version,
			store,
			inference.catalogue,
			orchestration,
			agents,
			(thread) =>
				Effect.gen(function* () {
					const conn = late.rpListener?.getConnectionForThread(thread);
					if (!conn) return;
					const r = yield* conn
						.call("runner.unload", { requestId: identityFactory.uuidv7Sync(), reason: "migration" })
						.pipe(Effect.mapError(mapStoreErr));
					if (asRecord(r.result).busy)
						return yield* new HostCallError({ code: "busy", message: "Mission is still running." });
					if (yield* awaitRunner(thread, false))
						return yield* new HostCallError({
							code: "busy",
							message: "Mission runner is still unloading.",
						});
				}),
			(thread, writer) =>
				Effect.gen(function* () {
					if (late.runners) {
						yield* late.runners.fenceThread(thread, writer).pipe(Effect.mapError(mapStoreErr));
					}
					if (late.broker) {
						yield* late.broker.invalidateThread(thread, writer);
					}
				}),
			(scope, seat, thread, profile) =>
				Effect.gen(function* () {
					const existing = () =>
						store
							.read((tx) =>
								tx.get<{ scope: string; seat: string; role: string }>(
									"SELECT coalesce(project_id,account_id) AS scope,staff_id AS seat,role FROM threads WHERE thread_id=? AND placement_state='here'",
									thread,
								),
							)
							.pipe(Effect.mapError(mapStoreErr));
					const valid = (r: { scope: string; seat: string; role: string } | null | undefined) =>
						r?.scope === scope && r.seat === seat && r.role === "staff";
					yield* localCall(
						"thread.create",
						{
							threadId: thread,
							...(scope.startsWith("acct_") ? { accountId: scope } : { projectId: scope }),
							role: "staff",
							staffId: seat,
							inferenceProfileId: profile,
						},
						undefined,
						false,
					).pipe(
						Effect.catch((err) =>
							existing().pipe(Effect.flatMap((r) => (valid(r) ? Effect.void : Effect.fail(err)))),
						),
					);
				}),
			options.executiveConnectors,
			{
				onDeliveryWake: wakes.delivery.trigger,
				onMissionWake: wakes.mission.trigger,
				onMoveWake: wakes.move.trigger,
				scheduler,
				edge: () =>
					late.edgeUplink && options.edgeUplink
						? { uplink: late.edgeUplink, accountId: options.edgeUplink.accountId }
						: undefined,
				...(options.projectDbIdleTtlMs !== undefined
					? { projectDbIdleTtlMs: options.projectDbIdleTtlMs }
					: {}),
			},
		);
		return { agents, missions };
	});
}
