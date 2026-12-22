import type { RunnerCredentials } from "@hudson/inference/types";
import type { DreamCoordinatorService } from "@hudson/project/memory-dream";
import type { P256PublicJwk } from "@hudson/protocol/crypto";
import type { DpopSigner } from "@hudson/protocol/dpop";
import type { ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import type { TrialJournalEntry } from "@hudson/protocol/release";
import type { TimingService } from "@hudson/shared/timing";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type { AdmissionConfig, RunAdmissionService } from "../admission.ts";
import type { HostChannelsBridgeService } from "../bridges.ts";
import type { HostChannelsOptions, HostChannelsService } from "../channels-runtime.ts";
import type { DeliveryLedgerService, DeliveryRow } from "../deliveries.ts";
import type { DirectoryPublisherService } from "../directory-publisher.ts";
import type { ExternalHarnessDiscoveryOptions } from "../environments.ts";
import type { HostCallError, HostStoreError } from "../errors.ts";
import type { EvaluationContract } from "../executive-evaluation.ts";
import type { ExternalShareServiceApi } from "../external-share/index.ts";
import type { GatewayOutageMonitorService } from "../gateway-outage-monitor.ts";
import type { HostOutbox } from "../host-outbox.ts";
import type { HubPeerService } from "../hub-peer.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { ArrivingUplink } from "../inbox/arriving.ts";
import type { HostInference } from "../inference.ts";
import type { HostLayout } from "../layout.ts";
import type { makeHostMissions } from "../mission-runtime.ts";
import type { NativeCarriers, NativeNoiseTrust } from "../native-carriers.ts";
import type { PowerInhibitorService } from "../power-inhibitor.ts";
import type { PrPoller } from "../pr-poller.ts";
import type { HostRecoveryService } from "../recovery.ts";
import type { ReleaseSource } from "../releases.ts";
import type { HostRemovalService } from "../removal.ts";
import type {
	HostBrokerSupervisorService,
	ProcessSpawner,
	RpSocketListenerHandle,
	RunnerSupervisorService,
} from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type {
	ChannelPublisherService,
	LocalBlobStoreService,
	LocalSspCallHandler,
	LocalSspServerHandle,
	PeerUidInspector,
} from "../session.ts";
import type { SharedReviewOptions } from "../shared/service.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { TeamSharingService } from "../team-sharing/index.ts";
import type {
	EdgeFetchPort,
	HostEdgeUplinkOptions,
	HostEdgeUplinkService,
	HostInboundKeyResolver,
} from "../uplink.ts";
import type { WorktreeReaper } from "../worktree-reaper.ts";
import type { WorktreeService } from "../worktree-service.ts";
import type { ShutdownReason } from "./constants.ts";
import type { DaemonDiscoveryRecord } from "./preflight.ts";
import type {
	DaemonCalls,
	DaemonControl,
	DaemonListeners,
	DaemonMountRegistration,
	DaemonMounts,
	HostWatchdog,
} from "./primitives.ts";

export interface DaemonChannelBindingTarget {
	readonly bindingId: string;
	readonly targetKey?: string;
	readonly threadId?: string;
}

export interface DaemonEdgeUplinkOptions {
	readonly controlOrigin: string;
	readonly accountId: string;
	readonly hostPrincipalId?: string;
	readonly dpopPublicKey?: P256PublicJwk;
	readonly dpopSigner?: DpopSigner;
	readonly hostKxPrivateKey?: HostInboundKeyResolver;
	readonly jurisdiction?: "default" | "eu";
	readonly fetchPort?: EdgeFetchPort;
	readonly pollIntervalMs?: number;
	readonly eventPollLimit?: number;
	readonly channelBindingIds?: readonly string[];
	readonly channelBindings?: readonly DaemonChannelBindingTarget[];
	readonly flushChannelOffers?: boolean;
	readonly resolveEventTarget?: HostEdgeUplinkOptions["resolveEventTarget"];
	readonly resolveChannelTarget?: HostEdgeUplinkOptions["resolveChannelTarget"];
	readonly resolveHostWebhookCredentials?: HostEdgeUplinkOptions["resolveHostWebhookCredentials"];
}

export interface ExecutiveRoomSeat {
	thread: string;
	binding: string;
	scope: string;
	name: string;
	account: string | null;
}

export interface DaemonRuntimeOptions {
	readonly rooms?: {
		open: (
			thread: string,
			binding: string,
			surface: "web" | "mobile" | "desktop",
			rebind?: boolean,
			scope?: string,
		) => Promise<string>;
		reconcile: (seats: readonly ExecutiveRoomSeat[]) => Promise<void>;
		close: () => Promise<void>;
		hasOrigin?: (scopeOrThread: string, origin: string) => Promise<boolean>;
		origins?: () => Promise<
			readonly {
				thread: string;
				surface: "web" | "mobile" | "desktop";
				scope?: string;
				origin: string;
			}[]
		>;
	};
	readonly evaluationContract?: EvaluationContract;
	readonly executiveConnectors?: ExecutiveConnectors;
	readonly projectDbIdleTtlMs?: number;
	readonly homePath: string;
	readonly version?: string;
	readonly release?: ReleaseSource;
	readonly productTelemetryTiming?: TimingService;
	readonly runnerExecutable?: string;
	readonly runnerExecutableArgs?: readonly string[];
	readonly inferenceBaseURL?: string;
	readonly brokerCall?: (request: {
		readonly socketPath: string;
		readonly hello: {
			readonly ticket: string;
			readonly threadId: string;
			readonly runnerInstanceId: string;
			readonly placementEpoch: number;
		};
		readonly method: string;
		readonly params: Record<string, unknown>;
		readonly body?: Uint8Array<ArrayBuffer>;
	}) => Effect.Effect<unknown, HostCallError>;
	readonly inferenceCredentials?: RunnerCredentials;
	readonly loopbackCatalogueCredential?: import("@hudson/inference/catalogue").CatalogueServiceOptions["credential"];
	readonly brokerExecutable?: string;
	readonly brokerTicketKey?: Uint8Array<ArrayBuffer>;
	readonly brokerEpoch?: number;
	readonly spawner?: ProcessSpawner;
	readonly admissionConfig?: Partial<AdmissionConfig>;
	readonly trial?: TrialJournalEntry | null;
	readonly allowRoot?: boolean;
	readonly mounts?: Readonly<Record<string, DaemonMountRegistration>>;
	readonly peerInspector?: PeerUidInspector;
	readonly reconcileIntervalMs?: number;
	readonly diskPressureIntervalMs?: number;
	readonly deliveryPollIntervalMs?: number;
	readonly schedulerIntervalMs?: number;
	readonly sourceRenewalIntervalMs?: number;
	readonly onDispatchDelivery?: (
		delivery: DeliveryRow,
	) => Effect.Effect<unknown, HostCallError | HostStoreError>;
	readonly autoSpawnRunners?: boolean;
	readonly harnessDiscoveryOptions?: ExternalHarnessDiscoveryOptions;
	readonly sampleDiskAvailableBytes?: () => Effect.Effect<bigint>;
	readonly edgeUplink?: DaemonEdgeUplinkOptions;
	readonly sharedReview?: SharedReviewOptions;
	readonly lanBind?: string;
	readonly rtcIceServers?: readonly { readonly urls: string }[];
	readonly noiseTrust?: {
		readonly accountId: string;
		readonly trust: NativeNoiseTrust;
	};
	readonly sspWebSocket?:
		| false
		| {
				readonly port?: number;
				readonly allowedOrigins?: readonly string[];
				readonly allowAnyLoopbackOrigin?: boolean;
		  };
	readonly channels?: HostChannelsOptions;
	readonly auditSegmentBytes?: number;
}

export interface DaemonRuntimeHandle {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly discovery: DaemonDiscoveryRecord;
	readonly store: HostStoreWorkerService;
	readonly publisher: ChannelPublisherService;
	readonly blobs: LocalBlobStoreService;
	readonly deliveries: DeliveryLedgerService;
	readonly admission: RunAdmissionService;
	readonly scheduler: HostSchedulerService;
	readonly runners: RunnerSupervisorService;
	readonly broker: HostBrokerSupervisorService;
	readonly removal: HostRemovalService;
	readonly recovery: HostRecoveryService;
	readonly inference: HostInference;
	readonly channelsBridge: HostChannelsBridgeService;
	readonly channels: HostChannelsService;
	readonly rpListener: RpSocketListenerHandle;
	readonly calls: DaemonCalls;
	readonly control: DaemonControl;
	readonly mounts: DaemonMounts;
	readonly sspMethods: readonly string[];
	readonly rpMethods: readonly string[];
	readonly listeners: DaemonListeners;
	readonly watchdog: HostWatchdog;
	readonly daemonServer: LocalSspServerHandle;
	readonly ownerServer: LocalSspServerHandle;
	readonly lanAddresses: readonly string[];
	readonly uplink?: HostEdgeUplinkService;
	readonly channelBindingIds: readonly string[];
	readonly syncChannelBindingEpochs: () => Effect.Effect<void>;
	readonly dispatchPendingDeliveriesOnce: () => Effect.Effect<number>;
	readonly runSchedulerTickOnce: () => Effect.Effect<number>;
	readonly wakeTimers?: () => void;
	readonly gatewayOutageMonitor?: GatewayOutageMonitorService;
	readonly prPoller?: typeof PrPoller.Service;
	readonly worktreeService?: typeof WorktreeService.Service;
	readonly worktreeReaper?: typeof WorktreeReaper.Service;
	readonly powerInhibitor?: PowerInhibitorService;
	readonly dreamCoordinator?: DreamCoordinatorService;
	readonly teamSharing?: TeamSharingService;
	readonly externalShare?: ExternalShareServiceApi;
	readonly shutdown: (reason: ShutdownReason) => Effect.Effect<void, HostStoreError>;
}

export class DaemonRuntime extends Context.Service<DaemonRuntime, DaemonRuntimeHandle>()(
	"@hudson/host/DaemonRuntime",
) {}

export type HostMissionsRuntime = Effect.Success<ReturnType<typeof makeHostMissions>>;

export type LocalRequestBuilder = (
	method: string,
	params: unknown,
	requestId?: string,
	owner?: boolean,
) => Parameters<LocalSspCallHandler>[0];

export interface DaemonLateBindings {
	threadsChanged: () => void;
	rpListener: RpSocketListenerHandle | undefined;
	runners: RunnerSupervisorService | undefined;
	broker: HostBrokerSupervisorService | undefined;
	hostChannels: HostChannelsService | undefined;
	hostOutbox: HostOutbox | undefined;
	edgeUplink: ArrivingUplink | undefined;
	hubPeer: HubPeerService | undefined;
	nativeCarriers: NativeCarriers | undefined;
	directory: DirectoryPublisherService | undefined;
	edgeUplinkFiber: Fiber.Fiber<void, never> | undefined;
	resolvedBindingIds: readonly string[];
	syncChannelBindingEpochs: () => Effect.Effect<void>;
	dispatchSspCall: LocalSspCallHandler;
	shutdownFn: (reason: ShutdownReason) => Effect.Effect<void, HostStoreError>;
}

export interface TrackedDaemonFibers {
	readonly outboxFiber: Fiber.Fiber<never, never>;
	readonly reconcileFiber: Fiber.Fiber<never, never>;
	readonly diskPressureFiber: Fiber.Fiber<never, never>;
	readonly deliveryDispatchFiber: Fiber.Fiber<never, never>;
	readonly moveFiber: Fiber.Fiber<never, never>;
	readonly missionFiber: Fiber.Fiber<never, never>;
	readonly calendarFiber: Fiber.Fiber<never, never> | undefined;
	readonly schedulerFiber: Fiber.Fiber<never, never>;
	readonly sourceRenewalFiber: Fiber.Fiber<never, never>;
}
