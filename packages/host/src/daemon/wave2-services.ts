import { join } from "node:path";
import {
	DreamCoordinator,
	DreamCoordinatorLive,
	type DreamCoordinatorService,
} from "@hudson/project/memory-dream";
import { x25519Agree } from "@hudson/protocol/crypto";
import {
	IdentityFactory,
	IdentityFactoryLive,
	type IdentityFactoryService,
} from "@hudson/shared/identity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import {
	AttentionFirewall,
	AttentionFirewallLive,
	type AttentionFirewallService,
} from "../attention-firewall.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { HostCallError } from "../errors.ts";
import { createExternalShareApprovalBroker } from "../external-share/approval.ts";
import {
	ExternalShareService,
	type ExternalShareServiceApi,
	ExternalShareServiceLive,
} from "../external-share/index.ts";
import {
	GatewayOutageMonitor,
	GatewayOutageMonitorLive,
	type GatewayOutageMonitorService,
} from "../gateway-outage-monitor.ts";
import type { HostIdentityRecord } from "../identity.ts";
import {
	PowerInhibitor,
	PowerInhibitorLive,
	type PowerInhibitorService,
} from "../power-inhibitor.ts";
import { PrPoller, PrPollerLive } from "../pr-poller.ts";
import { registerSandboxedCheckoutGuard } from "../sandboxed-checkout-guard.ts";
import type { ChannelPublisherService } from "../session.ts";
import { registerHostWaveServices } from "../ssp/host-services-registry.ts";
import { makeThreadForkOfferStore, type ThreadForkOfferStore } from "../ssp/thread-fork.ts";
import type { HostStoreWorkerService } from "../store.ts";
import {
	TeamShareAuth,
	TeamShareAuthLive,
	TeamSharing,
	TeamSharingLive,
	type TeamSharingService,
} from "../team-sharing/index.ts";
import { WorktreeReaper, WorktreeReaperLive } from "../worktree-reaper.ts";
import { WorktreeService, WorktreeServiceLive } from "../worktree-service.ts";
import type { DaemonRuntimeHandle } from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

interface DaemonWave2Services {
	readonly identityFactory: IdentityFactoryService;
	readonly attentionFirewall: AttentionFirewallService;
	readonly gatewayOutageMonitor: GatewayOutageMonitorService;
	readonly prPoller: typeof PrPoller.Service;
	readonly worktreeService: typeof WorktreeService.Service;
	readonly worktreeReaper: typeof WorktreeReaper.Service;
	readonly powerInhibitor: PowerInhibitorService;
	readonly dreamCoordinator: DreamCoordinatorService;
	readonly teamSharing: TeamSharingService;
	readonly externalShare: ExternalShareServiceApi;
	readonly forkOfferStore: ThreadForkOfferStore;
	readonly handleFields: Pick<
		DaemonRuntimeHandle,
		| "gatewayOutageMonitor"
		| "prPoller"
		| "worktreeService"
		| "worktreeReaper"
		| "powerInhibitor"
		| "dreamCoordinator"
		| "teamSharing"
		| "externalShare"
	>;
}

const resolveOrBuild = <Id, S, E = never>(
	tag: Context.Key<Id, S>,
	layer: Layer.Layer<Id, E, Scope.Scope>,
): Effect.Effect<S, E, Scope.Scope> =>
	Effect.gen(function* () {
		const provided = yield* Effect.serviceOption(tag);
		if (Option.isSome(provided)) return provided.value;
		const scope = yield* Effect.scope;
		const ctx = yield* Layer.buildWithScope(layer, scope);
		return Context.get(ctx, tag);
	});

export function resolveDaemonWave2Services(options: {
	readonly homeDir: string;
	readonly exportsDir: string;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly deliveries?: DeliveryLedgerService;
	readonly publisher: ChannelPublisherService;
	readonly wakes: DaemonWakes;
}): Effect.Effect<DaemonWave2Services, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const identityFactory = yield* resolveOrBuild(IdentityFactory, IdentityFactoryLive);
		const attentionFirewall = yield* resolveOrBuild(AttentionFirewall, AttentionFirewallLive);
		const gatewayOutageMonitor = yield* resolveOrBuild(
			GatewayOutageMonitor,
			GatewayOutageMonitorLive({
				onRecovered: (event) => {
					options.wakes.delivery.trigger();
					for (const threadId of event.affectedThreadIds) {
						options.publisher.publish(`thread:${threadId}`, {
							kind: "gateway.recovered",
							baseUrl: event.baseUrl,
							threadId,
							recoveredAtMs: event.recoveredAtMs,
						});
					}
				},
			}),
		);
		const prPoller = yield* resolveOrBuild(PrPoller, PrPollerLive);
		const worktreeIntentDir = join(options.homeDir, "worktree-intents");
		const baseWorktreeService = yield* resolveOrBuild(WorktreeService, WorktreeServiceLive);
		const worktreeService = baseWorktreeService.withIntentDir(worktreeIntentDir);
		yield* worktreeService.recoverPending().pipe(Effect.ignore);
		const worktreeReaper = yield* resolveOrBuild(WorktreeReaper, WorktreeReaperLive);
		yield* worktreeReaper.configure({
			enabled: true,
			store: options.store,
			intentDir: worktreeIntentDir,
		});
		yield* prPoller.attachStore({
			store: options.store,
			hostId: options.identity.hostId,
		});
		const powerInhibitor = yield* resolveOrBuild(PowerInhibitor, PowerInhibitorLive());
		const dreamCoordinator = yield* resolveOrBuild(
			DreamCoordinator,
			DreamCoordinatorLive(options.store.connection),
		);
		const teamDir = join(options.homeDir, "team-sharing");
		const teamSharing = yield* resolveOrBuild(
			TeamSharing,
			TeamSharingLive({
				rootDir: teamDir,
				hostId: options.identity.hostId,
				localEndpointId: options.identity.hostId,
				staticNoiseKey: {
					publicKey: options.identity.x25519PublicKey,
					agree: (remote) => x25519Agree(options.identity.x25519PrivateKey, remote),
				},
				signingIdentity: {
					signingPublicJwk: options.identity.signingPublicJwk,
					kxPublicJwk: options.identity.kxPublicJwk,
					kxPrivateKey: options.identity.kxPrivateKey,
					sign: (message) => options.identity.signEs256(message),
				},
				...(options.deliveries !== undefined
					? {
							hostHooksDeps: {
								store: options.store,
								deliveries: options.deliveries,
								defaultCheckoutPath: options.homeDir,
							},
						}
					: {}),
			}),
		);
		const teamAuth = yield* resolveOrBuild(
			TeamShareAuth,
			TeamShareAuthLive({ rootDir: teamDir, hostId: options.identity.hostId }),
		).pipe(Effect.catch(() => Effect.succeed(teamSharing.auth)));
		const unregisterSandboxedGuard = registerSandboxedCheckoutGuard(
			(candidate) =>
				teamSharing.auth.isCheckoutSandboxed(candidate) || teamAuth.isCheckoutSandboxed(candidate),
		);
		yield* Effect.addFinalizer(() => Effect.sync(unregisterSandboxedGuard));
		const externalShareApprovalBroker = createExternalShareApprovalBroker();
		const externalShare = yield* resolveOrBuild(
			ExternalShareService,
			ExternalShareServiceLive({
				store: options.store,
				approval: externalShareApprovalBroker.port,
			}),
		);
		registerHostWaveServices(options.store, {
			externalShare,
			externalShareApprovalBroker,
			teamSharing,
			attentionFirewall,
		});
		const forkOfferStore = yield* makeThreadForkOfferStore(options.exportsDir);
		return {
			identityFactory,
			attentionFirewall,
			gatewayOutageMonitor,
			prPoller,
			worktreeService,
			worktreeReaper,
			powerInhibitor,
			dreamCoordinator,
			teamSharing,
			externalShare,
			forkOfferStore,
			handleFields: {
				gatewayOutageMonitor,
				prPoller,
				worktreeService,
				worktreeReaper,
				powerInhibitor,
				dreamCoordinator,
				teamSharing,
				externalShare,
			},
		};
	});
}
