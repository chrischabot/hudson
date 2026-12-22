import { readFileSync } from "node:fs";
import { sspKnownFeatures } from "@hudson/protocol/ssp";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostLayout } from "../layout.ts";
import {
	type ChannelPublisherService,
	type LocalBlobStoreService,
	type LocalSspCallHandler,
	type PeerUidInspector,
	startLocalSspServer,
} from "../session.ts";
import { startSspWebSocketListener } from "../ssp-websocket.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { TeamSharingService } from "../team-sharing/index.ts";
import { makeHostTeamDispatchContext } from "../team-sharing-hooks.ts";
import { startDaemonNativeCarriers } from "./carriers.ts";
import { type DaemonDiscoveryRecord, publishDiscoveryRecord } from "./preflight.ts";
import type { DaemonCalls, DaemonControl, DaemonListeners, HostWatchdog } from "./primitives.ts";
import type { DaemonLateBindings, DaemonRuntimeOptions } from "./types.ts";

export const startDaemonTransports = ({
	layout,
	identity,
	daemonAuthToken,
	ownerAuthToken,
	publisher,
	blobs,
	peerInspector,
	dispatchSspCall,
	listeners,
	options,
	late,
	teamSharing,
	store,
	deliveries,
	triggerDeliveryWake,
}: {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly daemonAuthToken: string;
	readonly ownerAuthToken: string;
	readonly publisher: ChannelPublisherService;
	readonly blobs: LocalBlobStoreService;
	readonly peerInspector: PeerUidInspector;
	readonly dispatchSspCall: LocalSspCallHandler;
	readonly listeners: DaemonListeners;
	readonly options: DaemonRuntimeOptions;
	readonly late: DaemonLateBindings;
	readonly teamSharing?: TeamSharingService;
	readonly store?: HostStoreWorkerService;
	readonly deliveries?: DeliveryLedgerService;
	readonly triggerDeliveryWake?: () => void;
}) =>
	Effect.gen(function* () {
		const sspFeatures = () =>
			late.nativeCarriers !== undefined
				? sspKnownFeatures
				: sspKnownFeatures.filter((feature) => feature !== "rtc");

		const daemonServer = yield* startLocalSspServer({
			socketPath: layout.daemonSock,
			isOwnerSocket: false,
			authToken: daemonAuthToken,
			daemonEpoch: identity.sspEpoch,
			daemonPrincipal: identity.principalId,
			publisher,
			blobs,
			peerInspector,
			features: sspFeatures,
			onCall: dispatchSspCall,
		});
		listeners.register("daemon", daemonServer);

		const ownerServer = yield* startLocalSspServer({
			socketPath: layout.ownerSock,
			isOwnerSocket: true,
			authToken: ownerAuthToken,
			daemonEpoch: identity.sspEpoch,
			daemonPrincipal: identity.principalId,
			publisher,
			blobs,
			peerInspector,
			features: sspFeatures,
			onCall: dispatchSspCall,
		});
		listeners.register("owner", ownerServer);
		const carrierSockets = {
			owner: { path: layout.ownerSock, token: ownerAuthToken },
			daemon: { path: layout.daemonSock, token: daemonAuthToken },
		};
		const { peerEdgeSession, nativeCarriers } = yield* startDaemonNativeCarriers({
			options,
			identity,
			carrierSockets,
			late,
		});
		const teamDispatchHooks =
			teamSharing !== undefined && store !== undefined
				? makeHostTeamDispatchContext({
						store,
						deliveries,
						publisher,
						triggerDeliveryWake: triggerDeliveryWake ?? (() => undefined),
						checkoutRoot: layout.home,
					})
				: undefined;
		const sspWebSocket =
			options.sspWebSocket === false
				? undefined
				: yield* startSspWebSocketListener({
						daemonSock: layout.daemonSock,
						ownerSock: layout.ownerSock,
						mediaCaptureRoot: layout.home,
						mediaAuthToken: daemonAuthToken,
						...(teamSharing !== undefined ? { teamSharing } : {}),
						...(teamDispatchHooks !== undefined ? { teamDispatchHooks } : {}),
						...(options.sspWebSocket?.port !== undefined
							? { port: options.sspWebSocket.port }
							: {}),
						...(options.sspWebSocket?.allowedOrigins !== undefined
							? { allowedOrigins: options.sspWebSocket.allowedOrigins }
							: {}),
						...(options.sspWebSocket?.allowAnyLoopbackOrigin !== undefined
							? { allowAnyLoopbackOrigin: options.sspWebSocket.allowAnyLoopbackOrigin }
							: {}),
					});

		return {
			daemonServer,
			ownerServer,
			carrierSockets,
			peerEdgeSession,
			nativeCarriers,
			sspWebSocket,
		};
	});

export const openDaemonAdmission = ({
	layout,
	identity,
	daemonInstanceId,
	daemonAuthToken,
	ownerAuthToken,
	version,
	sspWebSocket,
	nativeCarriers,
	calls,
	control,
	watchdog,
	dispatchSspCall,
	options,
}: {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly daemonInstanceId: string;
	readonly daemonAuthToken: string;
	readonly ownerAuthToken: string;
	readonly version: string;
	readonly sspWebSocket: { readonly url: string; readonly ownerUrl: string } | undefined;
	readonly nativeCarriers: DaemonLateBindings["nativeCarriers"];
	readonly calls: DaemonCalls;
	readonly control: DaemonControl;
	readonly watchdog: HostWatchdog;
	readonly dispatchSspCall: LocalSspCallHandler;
	readonly options: DaemonRuntimeOptions;
}) =>
	Effect.gen(function* () {
		const startedAtMs = yield* Clock.currentTimeMillis;
		const discovery: DaemonDiscoveryRecord = {
			schemaVersion: 1,
			pid: identity.pid,
			bootId: identity.bootId,
			processStart: identity.processStart,
			hostId: identity.hostId,
			daemonInstanceId,
			epoch: identity.sspEpoch,
			token: daemonAuthToken,
			ownerToken: ownerAuthToken,
			version,
			daemonSock: layout.daemonSock,
			ownerSock: layout.ownerSock,
			runnerSock: layout.runnerSock,
			startedAtMs,
			...(sspWebSocket !== undefined
				? { sspWebSocket: sspWebSocket.url, sspWebSocketOwner: sspWebSocket.ownerUrl }
				: {}),
			...(nativeCarriers !== undefined && nativeCarriers.lanAddresses.length > 0
				? { lanAddresses: nativeCarriers.lanAddresses }
				: {}),
		};

		const openAdmission = Effect.gen(function* () {
			calls.start();
			if (options.edgeUplink)
				yield* dispatchSspCall({
					id: 0,
					method: "account.op",
					params: { op: "setup", args: { accountId: options.edgeUplink.accountId } },
					isOwnerSocket: true,
					peerUid: process.getuid?.() ?? 0,
					signal: new AbortController().signal,
				}).pipe(
					Effect.catch((error) => Effect.logWarning("Account Home not ensured", error.message)),
				);
			yield* publishDiscoveryRecord(layout, discovery);
		});
		if (control.trialPending) {
			// invariant(UJ-21/update-trial): a trial build stays closed to admission until the launcher has durably committed the trial, so a rollback never discards work the candidate accepted.
			const prepared = yield* control.markPrepared();
			yield* publishDiscoveryRecord(layout, {
				...discovery,
				trial: { trialId: prepared.trialId, phase: "prepared" },
			});
			const durableOutcome = Effect.sync(() => {
				try {
					const state = JSON.parse(readFileSync(layout.serviceJson, "utf8")) as {
						readonly activeCommit?: { readonly trialId?: unknown; readonly phase?: unknown } | null;
					};
					if (state.activeCommit?.trialId !== prepared.trialId) return "pending";
					return state.activeCommit.phase === "committed" ? "committed" : "rolled_back";
				} catch {
					return "pending";
				}
			});
			const awaitDurableCommit: Effect.Effect<boolean> = Effect.gen(function* () {
				while (true) {
					const outcome = yield* durableOutcome;
					if (outcome !== "pending") return outcome === "committed";
					yield* Effect.sleep(Duration.seconds(1));
				}
			});
			// invariant(specs/tla/release ReleaseWithoutCommitFromJournal): a lost or late SIGUSR1, or a launcher that died after its durable commit, must not leave a committed candidate closed for the life of the process, so after the in-memory wait ends the candidate follows service.json.
			yield* Effect.forkScoped(
				control.awaitCommit(Math.max(1_000, prepared.deadlineAtMs - startedAtMs)).pipe(
					Effect.as(true),
					Effect.catch(() =>
						control.trial?.phase === "rolled_back" ? Effect.succeed(false) : awaitDurableCommit,
					),
					Effect.flatMap((committed) => (committed ? openAdmission : Effect.void)),
					Effect.ignore,
				),
			);
		} else yield* openAdmission;
		yield* watchdog.pulse();
		return discovery;
	});
