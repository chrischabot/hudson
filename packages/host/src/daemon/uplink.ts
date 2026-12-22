import { webhookAttestation } from "@hudson/project/executive-room";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { PublishedDecision } from "@hudson/protocol/decisions-executive";
import { roomOrigin } from "@hudson/shared/room-origin";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { EDGE_BINDINGS_KEY, readEdgeBindingIds } from "../briefing.ts";
import { mapStoreErr } from "../call-support.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import { startDirectoryPublisher } from "../directory-publisher.ts";
import { HostCallError } from "../errors.ts";
import { makeEventAdmission } from "../event-admission.ts";
import { startHubPeer } from "../hub-peer.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { makeArrivals } from "../inbox/arriving.ts";
import type { HostInference } from "../inference.ts";
import { answerInlineDecision } from "../inline-decisions.ts";
import type { HostLayout } from "../layout.ts";
import { startPolicyDistribution } from "../policy-distribution.ts";
import type { HostPolicy } from "../policy-host.ts";
import type { PrPoller } from "../pr-poller.ts";
import { startProviderReplication } from "../provider-replication.ts";
import type { ProviderKeys } from "../sandbox-provider-keys.ts";
import type { ChannelPublisherService, LocalBlobStoreService } from "../session.ts";
import type { HostStoreWorkerService } from "../store.ts";
import {
	DEFAULT_EDGE_UPLINK_POLL_INTERVAL_MS,
	DEFAULT_EVENT_POLL_LIMIT,
	type makeEdgeSession,
	makeHostEdgeUplink,
} from "../uplink.ts";
import type { DaemonCalls } from "./primitives.ts";
import type { DaemonRoomCoordinator } from "./rooms.ts";
import type {
	DaemonChannelBindingTarget,
	DaemonLateBindings,
	DaemonRuntimeOptions,
	HostMissionsRuntime,
	LocalRequestBuilder,
} from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

const EDGE_BINDINGS_REFRESH_MS = 300_000;
const EdgeBindings = Schema.Struct({
	bindings: Schema.Array(
		Schema.Struct({
			bindingId: Schema.String,
			runtime: Schema.String,
			active: Schema.Boolean,
			hostId: Schema.optionalKey(Schema.String),
		}),
	),
});

export const startDaemonEdgeUplink = ({
	options,
	layout,
	identity,
	store,
	deliveries,
	blobs,
	inference,
	missions,
	calls,
	carrierSockets,
	peerEdgeSession,
	rooms,
	wakes,
	late,
	localRequest,
	policy,
	providerKeys,
	publisher,
	prPoller,
}: {
	readonly options: DaemonRuntimeOptions;
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly deliveries: DeliveryLedgerService;
	readonly blobs: LocalBlobStoreService;
	readonly inference: HostInference;
	readonly missions: HostMissionsRuntime;
	readonly calls: DaemonCalls;
	readonly carrierSockets: {
		readonly owner: { readonly path: string; readonly token: string };
		readonly daemon: { readonly path: string; readonly token: string };
	};
	readonly peerEdgeSession: ReturnType<typeof makeEdgeSession> | undefined;
	readonly rooms: DaemonRoomCoordinator;
	readonly wakes: DaemonWakes;
	readonly late: DaemonLateBindings;
	readonly localRequest: LocalRequestBuilder;
	readonly policy: HostPolicy;
	readonly providerKeys: ProviderKeys;
	readonly publisher: ChannelPublisherService;
	readonly prPoller?: typeof PrPoller.Service;
}) =>
	Effect.gen(function* () {
		const missionHome = missions.home;
		const eventAdmission = makeEventAdmission({
			missionHome,
			projectScopes: () => rooms.roomScopes().pipe(Effect.map((rows) => rows.map((r) => r.scope))),
			decide: () => inference.decide,
			missionProfile: (scope) =>
				missions.network.lookup(scope).pipe(Effect.map((network) => network.profileId)),
		});
		if (options.edgeUplink === undefined) return;

		const uplinkCfg = options.edgeUplink;
		// invariant(P0-1/identity): default DPoP and HPKE keys to the host's native P-256 identity so enrollment matches hostIdFromSigningKey(signingPublicJwk).
		const arrivals = makeArrivals((now) => {
			publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs: now });
		});
		const hostUplink = makeHostEdgeUplink({
			admitRoomOffer: (scope, incoming) =>
				eventAdmission.admit(scope, incoming, (scope, incoming) =>
					Effect.gen(function* () {
						yield* arrivals.note;
						const offer =
							incoming.verification === "none"
								? incoming
								: {
										...incoming,
										verifierSignature: base64UrlEncode(
											identity.signEs256(
												canonicalBytes(webhookAttestation(scope, identity.hostId, incoming)),
											),
										),
									};
						const home = yield* rooms.roomHome(scope);
						if (home === "remote")
							return (yield* rooms.sendHome(scope, "room-offer", offer)).handled === true;
						if (home)
							return (yield* missionHome.roomOffer(
								scope,
								identity.hostId,
								offer,
								identity.signingPublicJwk,
								yield* Clock.currentTimeMillis,
							)).handled;
						const ordinary = yield* store
							.read(
								(tx) =>
									!!tx.get(
										"SELECT 1 FROM threads WHERE thread_id=? AND placement_state='here' AND kind NOT IN ('chief','project') AND role NOT IN ('chief','project-manager','manager') AND NOT EXISTS(SELECT 1 FROM kv WHERE key='executive_fence:'||threads.thread_id)",
										offer.thread,
									),
							)
							.pipe(Effect.mapError(mapStoreErr));
						if (offer.room || !ordinary)
							return yield* new HostCallError({
								code: "unavailable",
								message: "Executive event needs an authoritative Home.",
							});
						return false;
					}),
				),
			answerExecutiveCard: (offer, thread, epoch, key) =>
				Effect.gen(function* () {
					const answer = offer.executive;
					if (!answer || !offer.pairedOwner || offer.principal.kind !== "owner")
						return yield* new HostCallError({
							code: "forbidden",
							message: "A paired channel owner is required.",
						});
					const res = yield* answerInlineDecision(
						late.dispatchSspCall,
						localRequest("channel.card.answer", answer, key),
						key,
						(objective) =>
							Effect.gen(function* () {
								const admitted = yield* deliveries
									.admit({
										threadId: thread,
										placementEpoch: epoch,
										requestId: key,
										kind: "input",
										interactive: true,
										sender: {
											type: "channel",
											id: offer.pairedOwner?.senderId,
											origin: "channel",
											bindingId: offer.bindingId,
											platform: offer.platform,
											principalKind: "owner",
											ownerChannelVerified: true,
										},
										payload: {
											content: [{ type: "text", text: answer.reply.text }],
											data: { objective, historyAudience: ["owner"] },
											whenBusy: "followUp",
										},
									})
									.pipe(Effect.mapError(mapStoreErr));
								wakes.delivery.trigger();
								return { submissionId: admitted.delivery.delivery_id };
							}),
					);
					return String(
						res.kind === "answered" && "submissionId" in res ? res.submissionId : res.kind,
					);
				}),
			controlOrigin: uplinkCfg.controlOrigin,
			accountId: uplinkCfg.accountId,
			hostId: identity.hostId,
			hostPrincipalId: uplinkCfg.hostPrincipalId ?? identity.principalId,
			dpopPublicKey: uplinkCfg.dpopPublicKey ?? identity.signingPublicJwk,
			dpopSigner: uplinkCfg.dpopSigner ?? identity.signingPrivateKey,
			hostKxPrivateKey: uplinkCfg.hostKxPrivateKey ?? identity.kxPrivateKey,
			...(uplinkCfg.jurisdiction !== undefined ? { jurisdiction: uplinkCfg.jurisdiction } : {}),
			store,
			deliveries,
			blobs,
			...(uplinkCfg.fetchPort !== undefined ? { fetchPort: uplinkCfg.fetchPort } : {}),
			...(uplinkCfg.resolveEventTarget !== undefined
				? { resolveEventTarget: uplinkCfg.resolveEventTarget }
				: {}),
			...(uplinkCfg.resolveChannelTarget !== undefined
				? { resolveChannelTarget: uplinkCfg.resolveChannelTarget }
				: {}),
			...(uplinkCfg.resolveHostWebhookCredentials !== undefined
				? { resolveHostWebhookCredentials: uplinkCfg.resolveHostWebhookCredentials }
				: {}),
			...(prPoller !== undefined
				? {
						onWebhookEvent: (draft) =>
							draft.provider === "github"
								? prPoller
										.accelerateFromEvent({
											provider: draft.provider,
											type: draft.type,
											externalId: draft.externalId,
											typed: draft.typed,
										})
										.pipe(Effect.asVoid)
								: Effect.void,
					}
				: {}),
		});
		const createdUplink = { ...hostUplink, arriving: arrivals.arriving };
		late.edgeUplink = createdUplink;
		const uplinkPollIntervalMs = Math.max(
			10,
			uplinkCfg.pollIntervalMs ?? DEFAULT_EDGE_UPLINK_POLL_INTERVAL_MS,
		);
		const eventPollLimit = Math.max(1, uplinkCfg.eventPollLimit ?? DEFAULT_EVENT_POLL_LIMIT);
		const configuredTargets: readonly DaemonChannelBindingTarget[] = [
			...(uplinkCfg.channelBindings ?? []),
			...(uplinkCfg.channelBindingIds ?? [])
				.filter((id) => !(uplinkCfg.channelBindings ?? []).some((b) => b.bindingId === id))
				.map((bindingId) => ({ bindingId })),
		];
		let bindingTargets = configuredTargets;
		const adoptEdgeBindings = (ids: readonly string[]) => {
			bindingTargets = [
				...configuredTargets,
				...ids
					.filter((id) => !configuredTargets.some((b) => b.bindingId === id))
					.map((bindingId) => ({ bindingId })),
			];
			late.resolvedBindingIds = bindingTargets.map((b) => b.bindingId);
		};
		adoptEdgeBindings(yield* readEdgeBindingIds(store));
		const refreshEdgeBindings = Effect.gen(function* () {
			const response = yield* createdUplink.authorizedFetch({
				method: "GET",
				path: `/v1/accounts/${encodeURIComponent(uplinkCfg.accountId)}/channels/bindings`,
			});
			if (!response.ok) return;
			const listed = yield* Schema.decodeUnknownEffect(EdgeBindings)(
				yield* Effect.tryPromise(() => response.json()),
			);
			const ids = listed.bindings
				.filter(
					(b) =>
						b.active &&
						b.runtime === "gateway" &&
						(b.hostId === undefined || b.hostId === identity.hostId),
				)
				.map((b) => b.bindingId)
				.sort();
			yield* store.write((tx, now) =>
				tx.run(
					`INSERT INTO kv(key,value_json,updated_ms) VALUES(?,?,?)
					 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_ms=excluded.updated_ms,revision=kv.revision+1`,
					EDGE_BINDINGS_KEY,
					JSON.stringify(ids),
					now,
				),
			);
			adoptEdgeBindings(ids);
		}).pipe(Effect.ignore);
		const flushChannelOffers = uplinkCfg.flushChannelOffers ?? false;
		const syncedEpochs = new Map<string, number>();

		const cardCursors = new Map<string, string>();
		const publishRoomWork = (scope: string) =>
			Effect.gen(function* () {
				const home = yield* rooms.roomHome(scope);
				if (!home) return;
				const after = cardCursors.get(scope) ?? "";
				const result = yield* home === "remote"
					? rooms.sendHome(scope, "room-cards", { after })
					: missionHome.roomCards(scope, identity.hostId, after, yield* Clock.currentTimeMillis);
				const cards = yield* Schema.decodeUnknownEffect(Schema.Array(PublishedDecision))(
					result.cards,
				);
				const targetKey = scope.startsWith("acct_") ? "account" : `project:${scope}`;
				for (const target of bindingTargets) {
					if (target.targetKey && target.targetKey !== targetKey) continue;
					for (const card of cards) {
						const key = `channel_decision_route:${sha256Hex(canonicalJson([target.bindingId, card]))}`;
						if (
							(target.threadId && target.threadId !== card.seat.thread) ||
							(yield* store.read((tx) => !!tx.get("SELECT 1 FROM kv WHERE key=?", key)))
						)
							continue;
						const sync = yield* createdUplink
							.syncChannelBindingEpoch({
								bindingId: target.bindingId,
								targetKey,
								threadId: card.seat.thread,
								epoch: card.seat.epoch,
								state: "settled",
							})
							.pipe(Effect.result);
						if (sync._tag === "Failure") continue;
						const placed = yield* store.read((tx) =>
							tx.get<{ account_id: string | null }>(
								"SELECT account_id FROM threads WHERE thread_id=? AND host_id=? AND placement_epoch=? AND placement_state='here'",
								card.seat.thread,
								identity.hostId,
								card.seat.epoch,
							),
						);
						if (!placed) continue;
						const room = roomOrigin(layout.home, [
							identity.hostId,
							identity.principalId,
							placed.account_id ?? identity.principalId,
							card.seat.thread,
							"web",
						]);
						const response = yield* createdUplink.authorizedFetch({
							method: "POST",
							path: `/v1/accounts/${encodeURIComponent(uplinkCfg.accountId)}/channels/bindings/${encodeURIComponent(target.bindingId)}/decisions`,
							body: { ...card, room: { port: room.port, binding: room.id } },
						});
						if (
							response.ok &&
							Schema.is(Schema.Struct({ published: Schema.Literal(true) }))(
								yield* Effect.tryPromise(() => response.json()),
							)
						)
							yield* store.write((tx, now) =>
								tx.run("INSERT OR IGNORE INTO kv VALUES(?,'true',1,?)", key, now),
							);
					}
				}
				cardCursors.set(scope, String(result.cursor ?? ""));
			});
		yield* rooms.forkCoalescedScopeWork(publishRoomWork, 50);
		yield* rooms.everyRoom(publishRoomWork, Math.max(60_000, uplinkPollIntervalMs));
		yield* rooms.everyRemoteRoom(publishRoomWork, Math.max(200, uplinkPollIntervalMs));
		const readLocalHomeEpoch = (target: DaemonChannelBindingTarget) =>
			store.read((tx) => {
				if (target.threadId !== undefined) {
					const row = tx.get<{ readonly placement_epoch: number }>(
						`SELECT placement_epoch FROM threads
						 WHERE thread_id = ? AND placement_state = 'here'`,
						target.threadId,
					);
					return row?.placement_epoch;
				}
				const key = target.targetKey ?? "account";
				if (key.startsWith("project:")) {
					const projectId = key.slice("project:".length);
					const row = tx.get<{ readonly placement_epoch: number }>(
						`SELECT placement_epoch FROM threads
						 WHERE project_id = ? AND placement_state = 'here'
						 ORDER BY updated_ms DESC LIMIT 1`,
						projectId,
					);
					return row?.placement_epoch;
				}
				const chiefRow = tx.get<{ readonly placement_epoch: number }>(
					`SELECT placement_epoch FROM threads
					 WHERE kind = 'chief' AND placement_state = 'here'
					 ORDER BY updated_ms DESC LIMIT 1`,
				);
				return chiefRow?.placement_epoch;
			});

		const syncOneBinding = (target: DaemonChannelBindingTarget, force = false) =>
			Effect.gen(function* () {
				const targetKey = target.targetKey ?? "account";
				const cacheKey = `${target.bindingId}:${targetKey}`;
				const liveEpoch = yield* readLocalHomeEpoch(target).pipe(
					Effect.orElseSucceed(() => undefined),
				);
				if (liveEpoch === undefined || liveEpoch < 1) return;
				const lastSynced = syncedEpochs.get(cacheKey) ?? 0;
				if (!force && liveEpoch <= lastSynced) return;
				const synced = yield* createdUplink
					.syncChannelBindingEpoch({
						bindingId: target.bindingId,
						targetKey,
						...(target.threadId !== undefined ? { threadId: target.threadId } : {}),
						epoch: liveEpoch,
						state: "settled",
					})
					.pipe(Effect.result);
				if (synced._tag === "Success") {
					syncedEpochs.set(cacheKey, synced.success.epoch);
				}
			});

		late.syncChannelBindingEpochs = () =>
			Effect.forEach(bindingTargets, (target) => syncOneBinding(target, false), {
				discard: true,
			});

		const pollEvents = () =>
			calls.state !== "active"
				? Effect.void
				: createdUplink.pollAndAdmitEvents({ limit: eventPollLimit }).pipe(
						Effect.tap((report) =>
							Effect.sync(() => {
								if (report.admitted > 0) wakes.delivery.trigger();
							}),
						),
						Effect.ignore,
					);
		const pollChannelOffers = (target: DaemonChannelBindingTarget) =>
			Effect.gen(function* () {
				yield* syncOneBinding(target, false);
				const pollRes = yield* createdUplink
					.pollAndAdmitChannelOffers({
						bindingId: target.bindingId,
						flush: flushChannelOffers,
					})
					.pipe(Effect.result);
				if (pollRes._tag === "Success") {
					if (pollRes.success.admitted > 0) wakes.delivery.trigger();
					if (pollRes.success.fenced > 0) {
						yield* syncOneBinding(target, true);
					}
				}
			});
		const uplinkSweeps = Semaphore.makeUnsafe(1);
		const sweepUplink = () =>
			Effect.suspend(() =>
				wakes.isShutdown()
					? Effect.void
					: uplinkSweeps.withPermit(
							pollEvents().pipe(
								Effect.andThen(
									Effect.forEach(bindingTargets, pollChannelOffers, { discard: true }),
								),
							),
						),
			);

		if (uplinkCfg.fetchPort === undefined && peerEdgeSession !== undefined)
			late.hubPeer = yield* startHubPeer({
				session: peerEdgeSession,
				controlOrigin: uplinkCfg.controlOrigin,
				accountId: uplinkCfg.accountId,
				identity,
				dispatch: late.dispatchSspCall,
				sockets: carrierSockets,
				onEventsHeld: () => uplinkSweeps.withPermit(pollEvents()),
				onChannelsOffered: (bindingId) =>
					Effect.gen(function* () {
						if (!bindingTargets.some((target) => target.bindingId === bindingId))
							yield* refreshEdgeBindings;
						yield* uplinkSweeps.withPermit(
							Effect.forEach(
								bindingTargets.filter((target) => target.bindingId === bindingId),
								pollChannelOffers,
								{ discard: true },
							),
						);
					}),
				onReady: () =>
					Effect.all(
						[
							refreshEdgeBindings.pipe(Effect.andThen(sweepUplink())),
							late.directory?.sync ?? Effect.void,
						],
						{ concurrency: 2, discard: true },
					),
			});
		if (late.hubPeer !== undefined) {
			const startedDirectory = yield* startDirectoryPublisher({
				store,
				accountId: uplinkCfg.accountId,
				hostId: identity.hostId,
				peer: late.hubPeer,
			});
			late.directory = startedDirectory;
			late.threadsChanged = startedDirectory.changed;
			startedDirectory.changed();
			if (peerEdgeSession !== undefined) {
				yield* startPolicyDistribution({
					policy,
					peer: late.hubPeer,
					session: peerEdgeSession,
					accountId: uplinkCfg.accountId,
					identity,
				});
				yield* startProviderReplication({
					keys: providerKeys,
					peer: late.hubPeer,
					session: peerEdgeSession,
					accountId: uplinkCfg.accountId,
					identity,
				});
			}
		}

		// invariant(AD-32/P2-18): run initial channel binding epoch sync inside the background edgeUplinkFiber so a slow or unreachable hub never blocks daemon startup.
		late.edgeUplinkFiber = yield* Effect.forkScoped(
			Effect.gen(function* () {
				if (!wakes.isShutdown()) {
					yield* refreshEdgeBindings;
					yield* late.syncChannelBindingEpochs().pipe(Effect.ignore);
				}
				yield* Effect.forkScoped(
					Effect.forever(
						Effect.sleep(Duration.millis(EDGE_BINDINGS_REFRESH_MS)).pipe(
							Effect.andThen(refreshEdgeBindings),
						),
					),
				);
				// invariant(AD-32 hub signals): a ready hub socket signals held events and channel offers and sweeps on every READY, so the host polls only while it has no ready hub socket
				yield* Effect.forever(
					Effect.sleep(Duration.millis(uplinkPollIntervalMs)).pipe(
						Effect.andThen(late.hubPeer?.status ?? Effect.succeed(undefined)),
						Effect.flatMap((peer) => (peer?.state === "ready" ? Effect.void : sweepUplink())),
					),
				);
			}),
		);
	});
