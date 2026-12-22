import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { isSspMethodName, sspMethodTable } from "@hudson/protocol/ssp";
import type { SspMethodContract, SspReplayClass } from "@hudson/protocol/ssp/primitives";
import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { RunAdmissionService } from "../admission.ts";
import type { AgentConnections } from "../agent-connections.ts";
import type { AttentionFirewallService } from "../attention-firewall.ts";
import type { HostChannelsBridgeService } from "../bridges.ts";
import type { makeCacheQualification } from "../cache-qualification.ts";
import { utf8Encoder } from "../call-support.ts";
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
import type { ThreadForkOfferStore } from "./thread-fork.ts";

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
	readonly attentionFirewall?: AttentionFirewallService;
	readonly terminals?: Readonly<Record<string, SspHandler>>;
	readonly speechTranscriber?: HostSpeechTranscriberService;
	readonly forkOfferStore?: ThreadForkOfferStore;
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

export const SspStoreContext = Context.Reference<HostStoreWorkerService | undefined>(
	"@hudson/host/Ssp/Store",
	{ defaultValue: () => undefined },
);

interface InFlightReceipt {
	readonly digest: string;
	readonly deferred: Deferred.Deferred<unknown, HostCallError | DaemonAdmissionError>;
}

const inFlightReceipts = new WeakMap<HostStoreWorkerService, Map<string, InFlightReceipt>>();

const getInFlightMap = (store: HostStoreWorkerService): Map<string, InFlightReceipt> => {
	let map = inFlightReceipts.get(store);
	if (!map) {
		map = new Map<string, InFlightReceipt>();
		inFlightReceipts.set(store, map);
	}
	return map;
};

export const contracted =
	(
		handler: SspHandler,
		storeOverride?: HostStoreWorkerService,
		contractOverride?: SspMethodContract,
	): SspHandler =>
	(call) =>
		Effect.gen(function* () {
			const method = call.req.method;
			const contract = isSspMethodName(method) ? sspMethodTable[method] : contractOverride;
			if (!contract)
				return yield* new HostCallError({
					code: "unsupported",
					message: `${method} has no SSP contract`,
				});
			const params = yield* decodeAgainst(
				contract.params,
				call.params,
				(message) => new HostCallError({ code: "invalid", message }),
			);
			const store = storeOverride ?? (yield* SspStoreContext);
			const replay: SspReplayClass | undefined = contract.replay;
			const explicitReqId = call.req.requestId;
			if (
				store === undefined ||
				explicitReqId === undefined ||
				(replay !== "idempotent_receipt" && replay !== "unsafe_no_retry")
			) {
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
			}

			const receiptKey = `ssp:${method}:${explicitReqId}`;
			const digest = hexEncode(sha256(utf8Encoder.encode(canonicalJson({ method, params }))));
			const inFlightMap = getInFlightMap(store);
			const existingInFlight = inFlightMap.get(receiptKey);
			if (existingInFlight) {
				if (existingInFlight.digest !== digest) {
					return yield* new HostCallError({
						code: "idempotency_conflict",
						message: `Request ${explicitReqId} already in flight with different parameters for ${method}`,
					});
				}
				if (replay === "unsafe_no_retry") {
					return yield* new HostCallError({
						code: "conflict",
						message: `Method ${method} is unsafe_no_retry and request ${explicitReqId} was already attempted`,
					});
				}
				return yield* Deferred.await(existingInFlight.deferred);
			}

			const pendingDeferred = yield* Deferred.make<unknown, HostCallError | DaemonAdmissionError>();
			const reserve = yield* store
				.write((tx, txNowMs) => {
					const existing = tx.get<{
						readonly digest: string;
						readonly state: string;
						readonly result_json: string | null;
					}>(
						"SELECT digest, state, result_json FROM host_requests WHERE request_id = ?",
						receiptKey,
					);
					if (existing) {
						if (replay === "unsafe_no_retry") {
							throw new HostCallError({
								code: existing.digest !== digest ? "idempotency_conflict" : "conflict",
								message: `Method ${method} is unsafe_no_retry and request ${explicitReqId} was already attempted`,
							});
						}
						if (existing.digest !== digest) {
							throw new HostCallError({
								code: "idempotency_conflict",
								message: `Request ${explicitReqId} already committed with different parameters for ${method}`,
							});
						}
						if (existing.state === "committed") {
							return { kind: "cached" as const, resultJson: existing.result_json };
						}
						if (existing.state === "pending") {
							const live = inFlightMap.get(receiptKey);
							if (live) {
								return { kind: "await_inflight" as const, entry: live };
							}
							tx.run(
								"UPDATE host_requests SET updated_ms = ? WHERE request_id = ? AND state = 'pending'",
								txNowMs,
								receiptKey,
							);
							inFlightMap.set(receiptKey, { digest, deferred: pendingDeferred });
							return { kind: "reserved" as const };
						}
						throw new HostCallError({
							code: "conflict",
							message: `Request ${explicitReqId} for ${method} was previously refused`,
						});
					}
					const live = inFlightMap.get(receiptKey);
					if (live) {
						if (live.digest !== digest) {
							throw new HostCallError({
								code: "idempotency_conflict",
								message: `Request ${explicitReqId} already in flight with different parameters for ${method}`,
							});
						}
						if (replay === "unsafe_no_retry") {
							throw new HostCallError({
								code: "conflict",
								message: `Method ${method} is unsafe_no_retry and request ${explicitReqId} was already attempted`,
							});
						}
						return { kind: "await_inflight" as const, entry: live };
					}
					tx.run(
						`INSERT INTO host_requests(request_id, digest, state, result_json, created_ms, updated_ms)
						 VALUES(?, ?, 'pending', NULL, ?, ?)`,
						receiptKey,
						digest,
						txNowMs,
						txNowMs,
					);
					inFlightMap.set(receiptKey, { digest, deferred: pendingDeferred });
					return { kind: "reserved" as const };
				})
				.pipe(
					Effect.mapError((error) => {
						const inner =
							typeof error === "object" && error !== null && "cause" in error ? error.cause : error;
						if (inner instanceof HostCallError) return inner;
						return new HostCallError({
							code: error.code === "busy" ? "busy" : "unavailable",
							message: error.message,
						});
					}),
				);

			if (reserve.kind === "await_inflight") {
				return yield* Deferred.await(reserve.entry.deferred);
			}

			if (reserve.kind === "cached") {
				const parsed = reserve.resultJson ? (JSON.parse(reserve.resultJson) as unknown) : {};
				return yield* decodeAgainst(
					contract.result,
					parsed,
					(message) =>
						new HostCallError({
							code: "incompatible",
							message: `${method} cached receipt outside contract: ${message}`,
						}),
				);
			}

			const execExit = yield* Effect.exit(
				handler({ ...call, params: params as Record<string, unknown> }).pipe(
					Effect.flatMap((result) =>
						decodeAgainst(
							contract.result,
							result,
							(message) =>
								new HostCallError({
									code: "incompatible",
									message: `${method} produced a result outside its contract: ${message}`,
								}),
						),
					),
				),
			);

			if (Exit.isSuccess(execExit)) {
				const encoded = canonicalJson(execExit.value);
				yield* Effect.uninterruptible(
					Effect.gen(function* () {
						yield* store
							.write((tx, txNowMs) => {
								tx.run(
									"UPDATE host_requests SET state = 'committed', result_json = ?, updated_ms = ? WHERE request_id = ?",
									encoded,
									txNowMs,
									receiptKey,
								);
							})
							.pipe(Effect.ignore);
						if (inFlightMap.get(receiptKey)?.deferred === pendingDeferred) {
							inFlightMap.delete(receiptKey);
						}
						yield* Deferred.done(pendingDeferred, Exit.succeed(execExit.value));
					}),
				);
				return execExit.value;
			}

			yield* Effect.uninterruptible(
				Effect.gen(function* () {
					yield* store
						.write((tx, txNowMs) => {
							if (replay === "unsafe_no_retry") {
								const err = Cause.squash(execExit.cause);
								const refusedJson = canonicalJson({
									error: err instanceof Error ? err.message : String(err),
								});
								tx.run(
									"UPDATE host_requests SET state = 'refused', result_json = ?, updated_ms = ? WHERE request_id = ?",
									refusedJson,
									txNowMs,
									receiptKey,
								);
							} else {
								tx.run(
									"DELETE FROM host_requests WHERE request_id = ? AND state = 'pending'",
									receiptKey,
								);
							}
						})
						.pipe(Effect.ignore);
					if (inFlightMap.get(receiptKey)?.deferred === pendingDeferred) {
						inFlightMap.delete(receiptKey);
					}
					yield* Deferred.done(pendingDeferred, Exit.failCause(execExit.cause));
				}),
			);
			return yield* Effect.failCause(execExit.cause);
		});
