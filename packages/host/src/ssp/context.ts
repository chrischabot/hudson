import { isSspMethodName, sspMethodTable } from "@hudson/protocol/ssp";
import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RunAdmissionService } from "../admission.ts";
import type { AgentConnections } from "../agent-connections.ts";
import type { HostChannelsBridgeService } from "../bridges.ts";
import type { makeCacheQualification } from "../cache-qualification.ts";
import type { HostChannelsService } from "../channels-runtime.ts";
import type {
	DaemonCalls,
	DaemonControl,
	DaemonListeners,
	DaemonRuntimeOptions,
	ExecutiveRoomSeat,
	HostWatchdog,
	ShutdownReason,
} from "../daemon.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { DiscoveredHarness, ExecutionEnvironmentService } from "../environments.ts";
import { type DaemonAdmissionError, HostCallError, type HostStoreError } from "../errors.ts";
import type { executiveEvaluation, SubscriptionExchange } from "../executive-evaluation.ts";
import type { HostOutbox } from "../host-outbox.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { ArrivingUplink } from "../inbox/arriving.ts";
import type { InboxPeers } from "../inbox/peers.ts";
import type { HostInference } from "../inference.ts";
import type { HostLayout } from "../layout.ts";
import type { makeHostMissions } from "../mission-runtime.ts";
import type { NativeCarriers } from "../native-carriers.ts";
import type { HostPolicy } from "../policy-host.ts";
import type { HostRecoveryService } from "../recovery.ts";
import type { HostReleasesService } from "../releases.ts";
import type { HostRemovalService } from "../removal.ts";
import type {
	HostBrokerSupervisorService,
	RpConnectionContext,
	RpSocketListenerHandle,
	RunnerSupervisorService,
} from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type {
	ChannelPublisherService,
	LocalBlobStoreService,
	LocalSspCallHandler,
} from "../session.ts";
import type { SharedReviews } from "../shared/service.ts";
import type { HostSpaces } from "../spaces.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { Studio } from "../studio.ts";
import type { HostTelemetry } from "../telemetry.ts";
import type { HostSpeechTranscriberService } from "./speech.ts";

export type ProjectPublication = {
	seq: number;
	event_key: string;
	project: string;
	kind: string | null;
};

export type HostMissions = Effect.Success<ReturnType<typeof makeHostMissions>>;

export interface SspDeps {
	readonly options: DaemonRuntimeOptions;
	readonly version: string;
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly inference: HostInference;
	readonly productionInference: boolean;
	readonly exchange: SubscriptionExchange;
	readonly evaluate: ReturnType<typeof executiveEvaluation>;
	readonly cacheQualification: ReturnType<typeof makeCacheQualification>;
	readonly publisher: ChannelPublisherService;
	readonly publicationSelect: string;
	readonly projects: ReturnType<ChannelPublisherService["getOrCreateChannel"]>;
	readonly publishProject: (event: ProjectPublication) => void;
	readonly blobs: LocalBlobStoreService;
	readonly deliveries: DeliveryLedgerService;
	readonly agents: AgentConnections;
	readonly missions: HostMissions;
	readonly missionHome: HostMissions["home"];
	readonly inboxPeers: InboxPeers;
	readonly admission: RunAdmissionService;
	readonly scheduler: HostSchedulerService;
	readonly channelsBridge: HostChannelsBridgeService;
	readonly channels: HostChannelsService;
	readonly removal: HostRemovalService;
	readonly recovery: HostRecoveryService;
	readonly environment: ExecutionEnvironmentService;
	readonly calls: DaemonCalls;
	readonly control: DaemonControl;
	readonly listeners: DaemonListeners;
	readonly watchdog: HostWatchdog;
	readonly runners: RunnerSupervisorService;
	readonly broker: HostBrokerSupervisorService;
	readonly rpListener: RpSocketListenerHandle;
	readonly daemonInstanceId: string;
	readonly discoverHarnesses: () => readonly DiscoveredHarness[];
	readonly triggerDeliveryWake: () => void;
	readonly onSourceChanged?: () => void;
	readonly onMissionWake?: (scope?: string) => void;
	readonly sampleDiskBytes: () => Effect.Effect<bigint>;
	readonly awaitRunner: (
		thread: string,
		present: boolean,
	) => Effect.Effect<RpConnectionContext | undefined>;
	readonly roomSeats: () => Effect.Effect<ExecutiveRoomSeat[], HostCallError>;
	readonly edgeUplink: ArrivingUplink | undefined;
	readonly nativeCarriers: NativeCarriers | undefined;
	readonly resolvedBindingIds: readonly string[];
	readonly syncChannelBindingEpochs: () => Effect.Effect<void>;
	readonly shutdownFn: (reason: ShutdownReason) => Effect.Effect<void, HostStoreError>;
	readonly dispatchSspCall: LocalSspCallHandler;
	readonly policy: HostPolicy;
	readonly releases: HostReleasesService;
	readonly telemetry: HostTelemetry;
	readonly hostOutbox: HostOutbox;
	readonly spaces: HostSpaces;
	readonly studio: Studio;
	readonly shared: SharedReviews | undefined;
	readonly identityFactory?: IdentityFactoryService;
	readonly terminals?: Readonly<Record<string, SspHandler>>;
	readonly speechTranscriber?: HostSpeechTranscriberService;
}

export interface SspCall {
	readonly req: Parameters<LocalSspCallHandler>[0];
	readonly params: Record<string, unknown>;
	readonly nowMs: number;
	readonly reqId: string;
}

export type SspHandler = (
	call: SspCall,
) => Effect.Effect<unknown, HostCallError | DaemonAdmissionError>;

export type SspHandlers = Readonly<Record<string, SspHandler>>;

export const ownerOnly =
	(handler: SspHandler): SspHandler =>
	(call) =>
		call.req.isOwnerSocket
			? handler(call)
			: Effect.fail(
					new HostCallError({ code: "forbidden", message: "The local owner is required." }),
				);

const decodeAgainst = (
	schema: Schema.Top,
	value: unknown,
	failure: (message: string) => HostCallError,
): Effect.Effect<unknown, HostCallError> =>
	Effect.try({
		try: () => Schema.decodeUnknownSync(schema as Schema.Decoder<unknown, never>)(value),
		catch: (error) => failure(error instanceof Error ? error.message : String(error)),
	});

export const contracted =
	(handler: SspHandler): SspHandler =>
	(call) =>
		Effect.gen(function* () {
			const method = call.req.method;
			if (!isSspMethodName(method))
				return yield* new HostCallError({
					code: "unsupported",
					message: `${method} has no SSP contract`,
				});
			const contract = sspMethodTable[method];
			const params = yield* decodeAgainst(
				contract.params,
				call.params,
				(message) => new HostCallError({ code: "invalid", message }),
			);
			const result = yield* handler({ ...call, params: params as Record<string, unknown> });
			return yield* decodeAgainst(
				contract.result,
				result,
				(message) =>
					new HostCallError({
						code: "incompatible",
						message: `${method} produced a result outside its contract: ${message}`,
					}),
			);
		});
