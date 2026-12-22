import { statfsSync } from "node:fs";
import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { makeRunAdmission } from "../admission.ts";
import { makeHostChannelsBridge, makeOrchestrationBridge } from "../bridges.ts";
import { readBrokerGrant } from "../broker-authority.ts";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { startHostChannels } from "../channels-runtime.ts";
import { makeDeliveryLedger } from "../deliveries.ts";
import { discoverExternalHarnesses } from "../environments.ts";
import { type DaemonPreflightError, HostCallError, type HostStoreError } from "../errors.ts";
import { makeEventTools } from "../event-tools.ts";
import { makeExecutionEnvironment } from "../fleet.ts";
import { makeHostOutbox } from "../host-outbox.ts";
import { loadOrCreateHostIdentity } from "../identity.ts";
import { makeHostInbox } from "../inbox/local.ts";
import { makeInboxPeers } from "../inbox/peers.ts";
import { openHostInference, validateHostInferenceOptions } from "../inference.ts";
import { makeHostPolicy } from "../policy-host.ts";
import { makeHostRecoveryService, openHostStoreRecovering } from "../recovery.ts";
import { makeHostReleases } from "../releases.ts";
import { makeHostRemovalService } from "../removal.ts";
import { makeRpDaemonDispatcher } from "../rp/dispatch.ts";
import {
	makeHostBrokerSupervisor,
	makeRunnerSupervisor,
	startRpSocketListener,
} from "../runners.ts";
import { makeHostScheduler } from "../scheduler.ts";
import { createPeerInspector, type LocalSspCallHandler, makeLocalBlobStore } from "../session.ts";
import { makeSharedReviews } from "../shared/service.ts";
import { makeHostSpaces } from "../spaces.ts";
import { makeEventSourceOps } from "../ssp/event-sources.ts";
import { makeSspHandlers } from "../ssp/registry.ts";
import { HostSpeechTranscriber } from "../ssp/speech.ts";
import { makeTerminalRegistry } from "../ssp/terminal.ts";
import { makeStudio } from "../studio.ts";
import { makeHostTelemetry } from "../telemetry.ts";
import { serveToolsSocket } from "../tools-socket.ts";
import { runBootRecovery } from "./boot-recovery.ts";
import { makeDeliveryDispatcher, makeSchedulerTickRunner } from "./dispatch.ts";
import {
	buildDaemonInferenceOptions,
	makeDaemonEvaluation,
	makeProjectUsageCoordinator,
} from "./inference.ts";
import { startDaemonBackgroundLoops } from "./loops.ts";
import { startDaemonMissions } from "./missions.ts";
import { acquireDaemonPreflight } from "./preflight.ts";
import {
	DaemonCalls,
	DaemonControl,
	DaemonListeners,
	DaemonMounts,
	HostWatchdog,
} from "./primitives.ts";
import { initProjectChannel } from "./project-channel.ts";
import { createDaemonRoomCoordinator } from "./rooms.ts";
import { makeDaemonShutdown } from "./shutdown.ts";
import { openDaemonAdmission, startDaemonTransports } from "./transports.ts";
import type {
	DaemonLateBindings,
	DaemonRuntimeHandle,
	DaemonRuntimeOptions,
	LocalRequestBuilder,
} from "./types.ts";
import { startDaemonEdgeUplink } from "./uplink.ts";
import { makeHostVoiceTranscriber } from "./voice.ts";
import { makeDaemonWakes } from "./wakes.ts";
import { resolveDaemonWave2Services } from "./wave2-services.ts";

export function startDaemonRuntime(
	options: DaemonRuntimeOptions,
): Effect.Effect<
	DaemonRuntimeHandle,
	DaemonPreflightError | HostStoreError | HostCallError,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const version = options.version ?? "1.0.0";
		const cliEntry = /(?:^|\/)bun(?:\.exe)?$/u.test(process.execPath)
			? [new URL("../../../../apps/cli/src/main.ts", import.meta.url).pathname]
			: [];
		const late: DaemonLateBindings = {
			threadsChanged: () => {},
			rpListener: undefined,
			runners: undefined,
			broker: undefined,
			hostChannels: undefined,
			hostOutbox: undefined,
			edgeUplink: undefined,
			hubPeer: undefined,
			nativeCarriers: undefined,
			directory: undefined,
			edgeUplinkFiber: undefined,
			resolvedBindingIds: [],
			syncChannelBindingEpochs: () => Effect.void,
			dispatchSspCall: () =>
				Effect.fail(new HostCallError({ code: "unavailable", message: "Daemon not ready" })),
			shutdownFn: () => Effect.void,
		};
		const localRequest: LocalRequestBuilder = (
			method: string,
			params: unknown,
			requestId?: string,
			owner = true,
		) => ({
			id: 0,
			method,
			params,
			...(requestId !== undefined ? { requestId } : {}),
			isOwnerSocket: owner,
			peerUid: process.getuid?.() ?? 0,
			signal: new AbortController().signal,
		});
		const localCall = (...args: Parameters<LocalRequestBuilder>) =>
			late.dispatchSspCall(localRequest(...args));
		const awaitRunner = (thread: string, present: boolean) =>
			Effect.gen(function* () {
				const end = (yield* Clock.currentTimeMillis) + 5000;
				while (
					!!late.rpListener?.getConnectionForThread(thread) !== present &&
					(yield* Clock.currentTimeMillis) < end
				)
					yield* Effect.sleep(25);
				return late.rpListener?.getConnectionForThread(thread);
			});

		const inferenceOptions = buildDaemonInferenceOptions(options);
		yield* validateHostInferenceOptions(inferenceOptions);
		const preflight = yield* acquireDaemonPreflight({
			homePath: options.homePath,
			...(options.allowRoot !== undefined ? { allowRoot: options.allowRoot } : {}),
		});
		const layout = preflight.layout;
		const identity = yield* loadOrCreateHostIdentity(layout);
		const store = yield* openHostStoreRecovering(layout, identity.hostId);
		const telemetry = yield* makeHostTelemetry({
			layout,
			identity,
			version,
			store,
			auditSegmentBytes: options.auditSegmentBytes,
			productTiming: options.productTelemetryTiming,
		});
		const inference = yield* openHostInference(
			store,
			layout.home,
			identity,
			version,
			inferenceOptions,
		).pipe(
			Effect.mapError((err) => new HostCallError({ code: "unavailable", message: err.message })),
		);
		const { exchange, cacheQualification, evaluate } = makeDaemonEvaluation(inference, options);
		const { publisher, publicationSelect, projects, publishProject } = yield* initProjectChannel({
			store,
			identity,
			late,
		});
		const wakes = yield* makeDaemonWakes();
		const deliveries = makeDeliveryLedger(store, { onPending: wakes.delivery.trigger });
		const w2 = yield* resolveDaemonWave2Services({
			homeDir: layout.home,
			exportsDir: layout.exportsDir,
			identity,
			store,
			deliveries,
			publisher,
			wakes,
		});
		const { identityFactory, attentionFirewall } = w2;

		const blobs = makeLocalBlobStore(layout.blobsDir);
		const orchestration = makeOrchestrationBridge(store, deliveries, wakes.delivery.trigger);
		yield* orchestration.reconcileSpawns();
		const scheduler = makeHostScheduler(store, { onWake: wakes.scheduler.trigger });
		const { agents, missions } = yield* startDaemonMissions({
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
		});
		const missionHome = missions.home;
		yield* Effect.forkScoped(
			Stream.runForEach(missionHome.changes, (scope) =>
				Effect.sync(() =>
					publisher.publish(
						`home:${scope}`,
						{ kind: "home.changed", scope },
						{ replaceable: true, equivalenceKey: scope },
					),
				),
			),
		);
		const admission = makeRunAdmission(store, options.admissionConfig);
		const channelsBridge = makeHostChannelsBridge(store);
		const removal = makeHostRemovalService(layout, store, {
			identity,
			scheduler,
			version,
			onHistoryForget: (scope) => w2.dreamCoordinator.notifyForget(scope).pipe(Effect.asVoid),
			account: () =>
				late.edgeUplink && options.edgeUplink
					? {
							uplink: late.edgeUplink,
							accountId: options.edgeUplink.accountId,
							controlOrigin: options.edgeUplink.controlOrigin,
						}
					: undefined,
		});
		yield* removal.armTrashPurge();
		const recovery = makeHostRecoveryService(layout, store, (receipt) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				publisher.publish(
					`thread:${receipt.threadId}`,
					{ kind: "thread.recovery", receipt },
					{ nowMs },
				);
				publisher.publish("host:threads", { kind: "thread.recovery", receipt }, { nowMs });
				if (late.hostChannels) {
					yield* late.hostChannels
						.notify({
							threadId: receipt.threadId,
							noticeId: `recovery:${receipt.threadId}:${receipt.kind}:${nowMs}`,
							urgency: receipt.kind === "quarantined" ? "important" : "routine",
							markdown:
								receipt.kind === "quarantined"
									? `This thread's storage was damaged (${receipt.reason}), so it was quarantined and its pending messages are held. Restore it with \`hudson thread recover ${receipt.threadId}\`.`
									: `This thread was restored from a verified snapshot and its held messages were released.`,
						})
						.pipe(Effect.ignore);
				}
			}),
		);
		const calls = new DaemonCalls();
		const control = new DaemonControl(options.trial ?? null);
		const mounts = new DaemonMounts();
		const listeners = new DaemonListeners();
		const watchdog = new HostWatchdog();

		const runners: ReturnType<typeof makeRunnerSupervisor> = makeRunnerSupervisor({
			resolveRole: missions.resolveRole,
			store,
			deliveries,
			runnerExecutable: options.runnerExecutable ?? process.execPath,
			runnerExecutableArgs:
				options.runnerExecutableArgs ?? (options.runnerExecutable === undefined ? cliEntry : []),
			...(options.inferenceBaseURL ? { inferenceBaseURL: options.inferenceBaseURL } : {}),
			runnerSocketPath: layout.runnerSock,
			homeDir: layout.home,
			releaseVersion: version,
			...(options.spawner !== undefined ? { spawner: options.spawner } : {}),
			recovery: {
				damaged: (threadId, reason, runnerInstanceId) =>
					recovery.quarantineThread(threadId, reason, runnerInstanceId).pipe(Effect.ignore),
				rested: (threadId) => recovery.keepSnapshot(threadId).pipe(Effect.ignore),
				unload: (threadId) => {
					const conn = late.rpListener?.getConnectionForThread(threadId);
					if (!conn) return Effect.succeed(false);
					return conn
						.call("runner.unload", { requestId: identityFactory.uuidv7Sync(), reason: "shutdown" })
						.pipe(
							Effect.map((r) => asRecord(r.result).busy !== true),
							Effect.orElseSucceed(() => false),
						);
				},
			},
		});
		late.runners = runners;

		const daemonAuthToken = base64UrlEncode(randomBytes(24));
		const ownerAuthToken = base64UrlEncode(randomBytes(24));
		const daemonInstanceId = `dmn_${base64UrlEncode(randomBytes(16))}`;

		const broker = makeHostBrokerSupervisor({
			authorize: (thread, runner, epoch) =>
				Effect.gen(function* () {
					if (thread === "host" && runner === daemonInstanceId)
						return { writer: 0, principal: "host" as const };
					if ((yield* missions.resolveRole(thread, epoch)) !== "ordinary")
						return yield* new HostCallError({
							code: "forbidden",
							message: "The Home principal requires a scoped executor.",
						});
					const allowed = yield* store
						.read((tx) => readBrokerGrant(tx, thread, runner, epoch))
						.pipe(Effect.mapError(mapStoreErr));
					if (!allowed)
						return yield* new HostCallError({
							code: "forbidden",
							message: "The runner no longer holds ordinary broker authority.",
						});
					return allowed;
				}),
			brokerExecutable: options.brokerExecutable ?? process.execPath,
			brokerArgs: options.brokerExecutable === undefined ? cliEntry : [],
			brokerSocketPath: layout.brokerSock,
			homeDir: layout.home,
			...(options.brokerTicketKey !== undefined ? { ticketKey: options.brokerTicketKey } : {}),
			...(options.brokerEpoch !== undefined ? { brokerEpoch: options.brokerEpoch } : {}),
			...(options.spawner !== undefined ? { spawner: options.spawner } : {}),
		});
		late.broker = broker;

		if (options.mounts) {
			for (const [name, reg] of Object.entries(options.mounts)) {
				yield* mounts.register(name, reg);
			}
		}

		const peerInspector = options.peerInspector ?? createPeerInspector();
		const discoverHarnesses = () => discoverExternalHarnesses(options.harnessDiscoveryOptions);
		const environment = yield* makeExecutionEnvironment({
			store,
			layout,
			identity,
			inference,
			discoverHarnesses,
		});
		yield* serveToolsSocket(environment.sandboxes, layout.home, { peerInspector });

		const policy = yield* makeHostPolicy({
			layout,
			identity,
			store,
			admission,
			runners,
			publisher,
			connection: (thread) => late.rpListener?.getConnectionForThread(thread),
			triggerDeliveryWake: wakes.delivery.trigger,
			telemetry,
		});
		const hostSpeechTranscriber = Option.getOrUndefined(
			yield* Effect.serviceOption(HostSpeechTranscriber),
		);
		const transcribeHostVoice = makeHostVoiceTranscriber({
			blobs,
			broker,
			daemonInstanceId,
			brokerCall: options.brokerCall,
			speechTranscriber: hostSpeechTranscriber,
		});
		const hostChannels = yield* startHostChannels({
			layout,
			identity,
			store,
			deliveries,
			channelsBridge,
			attentionFirewall,
			decide: inference.decide,
			...(options.channels ? { options: options.channels } : {}),
			...(transcribeHostVoice ? { transcribeVoice: transcribeHostVoice } : {}),
			edge: () =>
				late.edgeUplink && options.edgeUplink
					? {
							uplink: late.edgeUplink,
							accountId: options.edgeUplink.accountId,
							controlOrigin: options.edgeUplink.controlOrigin,
							...(late.hubPeer ? { hubPeer: late.hubPeer } : {}),
						}
					: undefined,
			onDeliveryAdmitted: wakes.delivery.trigger,
			accountConnection: (accountId, work) => missionHome.maintenanceConnection(accountId, work),
		});
		late.hostChannels = hostChannels;
		const hostOutbox = makeHostOutbox(store, () => late.edgeUplink, {
			onWake: wakes.outbox.trigger,
			onSettled: wakes.sourceRenewal.trigger,
		});
		late.hostOutbox = hostOutbox;
		const eventTools = makeEventTools({
			store,
			identity,
			missionHome,
			network: missions.network,
			sources: () =>
				makeEventSourceOps({
					missionHome,
					hostOutbox,
					edgeUplink: options.edgeUplink,
					onSourceChanged: wakes.sourceRenewal.trigger,
				}),
		});
		const spaces = makeHostSpaces({ store, home: layout.home });
		const studio = makeStudio({ store, missionHome, inference, publisher });
		const shared = options.sharedReview
			? makeSharedReviews({
					options: options.sharedReview,
					identity,
					store,
					missionHome,
					publisher,
				})
			: undefined;
		if (shared) yield* Effect.forkScoped(shared.run);
		const releases = yield* makeHostReleases({
			version,
			hostId: identity.hostId,
			source: options.release,
		});
		const { observeProjectUsage, flushThreadProjectUsage } = yield* makeProjectUsageCoordinator({
			store,
			inference,
			missions,
			identity,
		});
		const rpDispatcher = makeRpDaemonDispatcher({
			releases,
			channels: hostChannels,
			events: eventTools,
			inference,
			layout,
			identityFactory,
			daemonInstanceId,
			identity,
			store,
			deliveries,
			blobs,
			publisher,
			broker,
			scheduler,
			runners,
			missionTool: missions.tool,
			missionTerminal: (thread, instance, epoch, params) =>
				missions.terminal(thread, instance, epoch, params).pipe(
					Effect.tap(() => {
						const runId =
							typeof asRecord(params).runId === "string"
								? String(asRecord(params).runId)
								: undefined;
						return Effect.forkDetach(flushThreadProjectUsage(thread, runId));
					}),
				),
			observeProjectUsage,
			flushProjectUsage: (threadId) => flushThreadProjectUsage(threadId),
			getMountedHandler: (method) => mounts.getRpHandler(method),
			discoverHarnesses,
			onDeliveryAdmitted: wakes.delivery.trigger,
			policy,
			telemetry,
			spaces,
			studio,
		});
		// invariant(UJ-21): startup marks surviving runners detached, so it must finish before they can reconnect.
		yield* runners.reconcileOnStartup();
		const rpListener = yield* startRpSocketListener({
			socketPath: layout.runnerSock,
			onFrame: rpDispatcher,
			onDisconnect: (info) =>
				deliveries.reclaimHandedForRunner(info.runnerInstanceId).pipe(Effect.asVoid, Effect.ignore),
		});
		late.rpListener = rpListener;
		listeners.register("runner", rpListener);
		telemetry.bindRunnerReader((thread, method, params) =>
			rpListener.callRunner(thread, method, params, { timeoutMs: 10_000 }),
		);

		const sampleDiskBytes =
			options.sampleDiskAvailableBytes ??
			(() =>
				Effect.sync(() => {
					const st = statfsSync(layout.home);
					return BigInt(st.bavail) * BigInt(st.bsize);
				}));

		const dispatchPendingDeliveriesOnce = makeDeliveryDispatcher({
			store,
			identity,
			version,
			environment,
			rpListener,
			deliveries,
			publisher,
			runners,
			gatewayOutageMonitor: w2.gatewayOutageMonitor,
			powerInhibitor: w2.powerInhibitor,
			options,
			wakes,
		});
		const runSchedulerTickOnce = makeSchedulerTickRunner({
			store,
			scheduler,
			mounts,
			deliveries,
			publisher,
			wakes,
		});
		const rooms = createDaemonRoomCoordinator({
			store,
			identity,
			identityFactory,
			missions,
			deliveries,
			wakes,
			localCall,
		});

		const inboxPeers = yield* makeInboxPeers({
			store,
			identity,
			network: missions.network,
			publisher,
			label: agents.hostName,
			local: makeHostInbox({ identity, missionHome, store }),
			roomSeats: rooms.roomSeats,
			dispatch: localCall,
		});
		missions.network.answerPeers(inboxPeers.handle);
		missionHome.connectAsks(inboxPeers.homes, (scope) => {
			missions.markHomeDirty(scope);
			wakes.mission.trigger();
		});
		yield* Effect.forkScoped(inboxPeers.follow);

		const terminalRegistry = makeTerminalRegistry({ store, publisher });
		const sspHandlers = makeSspHandlers({
			releases,
			options,
			version,
			layout,
			identity,
			store,
			inference,
			productionInference:
				options.inferenceBaseURL === undefined &&
				options.inferenceCredentials === undefined &&
				options.loopbackCatalogueCredential === undefined,
			exchange,
			evaluate,
			cacheQualification,
			publisher,
			publicationSelect,
			projects,
			publishProject,
			blobs,
			deliveries,
			agents,
			missions,
			missionHome,
			inboxPeers,
			admission,
			scheduler,
			channelsBridge,
			channels: hostChannels,
			removal,
			recovery,
			environment,
			calls,
			control,
			listeners,
			watchdog,
			runners,
			broker,
			rpListener,
			daemonInstanceId,
			discoverHarnesses,
			triggerDeliveryWake: wakes.delivery.trigger,
			onSourceChanged: wakes.sourceRenewal.trigger,
			onMissionWake: (scope?: string) => {
				missions.markHomeDirty(scope);
				wakes.mission.trigger();
			},
			sampleDiskBytes,
			awaitRunner,
			roomSeats: rooms.roomSeats,
			get edgeUplink() {
				return late.edgeUplink;
			},
			get nativeCarriers() {
				return late.nativeCarriers;
			},
			get resolvedBindingIds() {
				return late.resolvedBindingIds;
			},
			syncChannelBindingEpochs: () => late.syncChannelBindingEpochs(),
			shutdownFn: (reason) => late.shutdownFn(reason),
			dispatchSspCall: (req) => late.dispatchSspCall(req),
			policy,
			telemetry,
			hostOutbox,
			spaces,
			studio,
			shared,
			identityFactory,
			attentionFirewall,
			terminals: terminalRegistry.handlers,
			forkOfferStore: w2.forkOfferStore,
			...(hostSpeechTranscriber !== undefined ? { speechTranscriber: hostSpeechTranscriber } : {}),
		});
		const dispatchSspCall: LocalSspCallHandler = (req) =>
			calls
				.run(
					Effect.gen(function* () {
						const mounted = mounts.getCall(req.method);
						if (mounted) return yield* mounted(req);

						const params = asRecord(req.params);
						const nowMs = yield* Clock.currentTimeMillis;
						const reqId =
							req.requestId ??
							(typeof params.requestId === "string" && params.requestId.length > 0
								? params.requestId
								: `req_${generateDaemonUlid(nowMs)}`);
						const elsewhere = yield* inboxPeers.forward(req, reqId);
						if (elsewhere) return elsewhere;
						const handler = sspHandlers.get(req.method);
						if (!handler)
							return yield* new HostCallError({
								code: "unsupported",
								message: `Unknown SSP method: ${req.method}`,
							});
						return yield* handler({ req, params, nowMs, reqId });
					}),
				)
				.pipe(
					Effect.catchTag("DaemonAdmissionError", (err) =>
						Effect.fail(
							new HostCallError({
								code: err.code,
								message: err.message,
								...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
							}),
						),
					),
				);
		late.dispatchSspCall = dispatchSspCall;

		const transports = yield* startDaemonTransports({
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
			teamSharing: w2.teamSharing,
			store,
			deliveries,
			triggerDeliveryWake: wakes.delivery.trigger,
		});

		yield* runBootRecovery(recovery, store);
		yield* Effect.forkDetach(recovery.keepRestedSnapshots().pipe(Effect.ignore));

		const discovery = yield* openDaemonAdmission({
			layout,
			identity,
			daemonInstanceId,
			daemonAuthToken,
			ownerAuthToken,
			version,
			sspWebSocket: transports.sspWebSocket,
			nativeCarriers: transports.nativeCarriers,
			calls,
			control,
			watchdog,
			dispatchSspCall,
			options,
		});

		const fibers = yield* startDaemonBackgroundLoops({
			options,
			store,
			identity,
			identityFactory,
			publisher,
			runners,
			admission,
			scheduler,
			missions,
			hostOutbox,
			eventTools,
			calls,
			watchdog,
			rpListener,
			sampleDiskBytes,
			dispatchPendingDeliveriesOnce,
			runSchedulerTickOnce,
			rooms,
			wakes,
			layout,
			deliveries,
			inference,
			...w2.handleFields,
		});

		yield* startDaemonEdgeUplink({
			publisher,
			options,
			layout,
			identity,
			store,
			deliveries,
			blobs,
			inference,
			missions,
			calls,
			carrierSockets: transports.carrierSockets,
			peerEdgeSession: transports.peerEdgeSession,
			rooms,
			wakes,
			late,
			localRequest,
			policy,
			providerKeys: environment.sandboxes.keys,
			prPoller: w2.prPoller,
		});

		const shutdown = makeDaemonShutdown({
			layout,
			store,
			publisher,
			terminalRegistry,
			runners,
			broker,
			calls,
			control,
			admission,
			mounts,
			listeners,
			wakes,
			fibers,
			late,
		});
		late.shutdownFn = shutdown;

		yield* Effect.addFinalizer(() => shutdown("stop").pipe(Effect.ignore));

		return {
			layout,
			identity,
			discovery,
			store,
			publisher,
			blobs,
			deliveries,
			admission,
			scheduler,
			runners,
			broker,
			removal,
			recovery,
			channelsBridge,
			channels: hostChannels,
			rpListener,
			calls,
			control,
			mounts,
			sspMethods: [...sspHandlers.keys()].sort(),
			rpMethods: rpDispatcher.methods,
			listeners,
			watchdog,
			daemonServer: transports.daemonServer,
			ownerServer: transports.ownerServer,
			lanAddresses: transports.nativeCarriers?.lanAddresses ?? [],
			...(late.edgeUplink !== undefined ? { uplink: late.edgeUplink } : {}),
			channelBindingIds: late.resolvedBindingIds,
			inference,
			syncChannelBindingEpochs: late.syncChannelBindingEpochs,
			dispatchPendingDeliveriesOnce,
			runSchedulerTickOnce,
			wakeTimers: () => {
				missions.markHomeDirty();
				for (const w of [
					wakes.delivery,
					wakes.outbox,
					wakes.move,
					wakes.mission,
					wakes.calendar,
					wakes.sourceRenewal,
				])
					w.trigger();
			},
			...w2.handleFields,
			shutdown,
		};
	});
}
