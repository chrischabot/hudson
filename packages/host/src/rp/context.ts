import type { ProjectId, ThreadId } from "@hudson/protocol/ids";
import { rpMethodTable } from "@hudson/protocol/rp";
import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HostChannelsService } from "../channels-runtime.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { DiscoveredHarness } from "../environments.ts";
import { HostCallError } from "../errors.ts";
import type { EventTools } from "../event-tools.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostInference } from "../inference.ts";
import type { HostLayout } from "../layout.ts";
import type { HostPolicy } from "../policy-host.ts";
import type { HostReleasesService } from "../releases.ts";
import type {
	HostBrokerSupervisorService,
	RpConnectionContext,
	RpFrameHandlerResult,
	RunnerSupervisorService,
} from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type { ChannelPublisherService, LocalBlobStoreService } from "../session.ts";
import type { HostSpaces } from "../spaces.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { Studio } from "../studio.ts";
import type { HostTelemetry } from "../telemetry.ts";

export interface RpDaemonDispatcherDeps {
	readonly channels?: HostChannelsService;
	readonly events?: EventTools;
	readonly inference?: HostInference;
	readonly layout?: HostLayout;
	readonly identityFactory?: IdentityFactoryService;
	readonly missionTool?: (
		thread: string,
		instance: string,
		epoch: number,
		params: unknown,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly missionTerminal?: (
		thread: string,
		instance: string,
		epoch: number,
		params: unknown,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly daemonInstanceId: string;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly blobs: LocalBlobStoreService;
	readonly publisher: ChannelPublisherService;
	readonly broker: HostBrokerSupervisorService;
	readonly scheduler: HostSchedulerService;
	readonly runners: RunnerSupervisorService;
	readonly getMountedHandler?: (
		method: string,
	) => ((params: unknown) => Effect.Effect<Record<string, unknown>, HostCallError>) | undefined;
	readonly discoverHarnesses?: () => readonly DiscoveredHarness[];
	readonly onDeliveryAdmitted?: () => void;
	readonly policy?: HostPolicy;
	readonly releases?: HostReleasesService;
	readonly telemetry?: Pick<HostTelemetry, "captureMode" | "exportCapture" | "audit">;
	readonly spaces?: HostSpaces;
	readonly studio?: Studio;
	readonly observeProjectUsage?: (
		projectId: typeof ProjectId.Type,
		threadId: typeof ThreadId.Type,
		runId: string,
		final: boolean,
	) => Effect.Effect<void>;
	readonly flushProjectUsage?: (threadId: string) => Effect.Effect<void>;
}

export interface RpCall {
	readonly method: string;
	readonly params: Record<string, unknown>;
	readonly body: Uint8Array<ArrayBuffer>;
	readonly connection: RpConnectionContext;
	readonly nowMs: number;
	readonly threadId: string;
	readonly runnerInstanceId: string;
	readonly placementEpoch: number;
}

export type RpHandler = (call: RpCall) => Effect.Effect<RpFrameHandlerResult, HostCallError>;

export type RpHandlers = Readonly<Record<string, RpHandler>>;

export const decodeRpParams = (
	method: string,
	params: unknown,
): Effect.Effect<Record<string, unknown>, HostCallError> =>
	Effect.try({
		try: () => {
			const descriptor = rpMethodTable[method];
			if (!descriptor) {
				throw new HostCallError({ code: "unsupported", message: `Unknown RP method: ${method}` });
			}
			return Schema.decodeUnknownSync(descriptor.params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown>;
		},
		catch: (error) =>
			error instanceof HostCallError
				? error
				: new HostCallError({
						code: "invalid",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
