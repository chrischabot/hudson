import type { BindingRuntime, StrangerPolicy } from "@hudson/channels/algebra";
import { normalizeMoveTargetKey } from "@hudson/channels/delivery";
import type { VerifiedSource } from "@hudson/events/sources";
import {
	base64UrlDecode,
	base64UrlEncode,
	type P256PublicJwk,
	p256JwkToPublicKey,
	randomBytes,
	toOwnedBytes,
	zeroize,
} from "@hudson/protocol/crypto";
import { DPOP_CLOCK_WINDOW_SECONDS, type VerifiedDpopProof } from "@hudson/protocol/dpop";
import {
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubWebSocketAttachment,
	hubDirectoryLiveIntervalsMs,
	hubLimits,
} from "@hudson/protocol/hub";
import {
	jwkThumbprint,
	type SignedMembershipEntry,
	type VerifiedRecoveryKey,
	type WebAuthnAssertion,
} from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type DurableAlarmServiceApi, makeDurableAlarmService } from "./alarm.ts";
import { type AuthServiceApi, makeAuthService, type ResolvedPrincipalAuthority } from "./auth.ts";
import { type BlobServiceApi, makeBlobService } from "./blobs.ts";
import {
	acquireProductionChannelAdapter,
	type ChannelBindingStoreApi,
	type HubChannelGatewayServiceApi,
	handleChannelGatewayHttpRequest,
	isChannelPlatform,
	makeChannelBindingStore,
} from "./channels.ts";
import { type DeviceCodeServiceApi, makeDeviceCodeService } from "./device-code.ts";
import { type DirectoryServiceApi, makeDirectoryService } from "./directory.ts";
import { HubError, hubError, hubErrorResponse, jsonNoStore } from "./errors.ts";
import {
	type EventIntakeServiceApi,
	type EventQueueServiceApi,
	hookTokenDigest,
	type InboundEmailRoutesServiceApi,
	type IngestShardServiceApi,
	makeEventIntakeService,
	makeEventQueueService,
	makeInboundEmailRoutesService,
	makeIngestShardService,
	makeSentinelService,
	type SentinelServiceApi,
} from "./events.ts";
import {
	handleKeeperHttpRequest,
	makeSandboxKeeperService,
	type SandboxKeeperServiceApi,
} from "./keeper.ts";
import { type MailboxServiceApi, makeMailboxService } from "./mailbox.ts";
import { type MembershipServiceApi, makeMembershipService } from "./membership.ts";
import {
	makePairingService,
	type PairingPlatformName,
	type PairingServiceApi,
} from "./pairings.ts";
import { makePasskeyService, type PasskeyServiceApi } from "./passkeys.ts";
import { makePlacementService, type PlacementServiceApi } from "./placement.ts";
import {
	isValidPushKeys,
	isValidPushTransport,
	makePushService,
	type PushEndpointPolicy,
	type PushServiceApi,
	type PushUrgency,
} from "./push.ts";
import { makePushTransports, type PushProviderConfig } from "./push-transports.ts";
import { makeRecoveryService, type RecoveryServiceApi } from "./recovery.ts";
import { makeSealedRegistry, type SealedRegistryService } from "./sealed-registry.ts";
import {
	type HubSocketsServiceApi,
	type HubTicketClaims,
	makeHubSocketsService,
} from "./sockets.ts";
import {
	type DurableObjectPort,
	defaultWebSocketPairFactory,
	initializeHubSchema,
	makeWebSocketUpgradeResponse,
	queryAll,
	queryOne,
	type R2BucketPort,
	runTx,
	type WebSocketPairFactory,
	type WebSocketPort,
} from "./storage.ts";

const ClockTime = Schema.String.pipe(Schema.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u)));
const PushPreferencesBody = Schema.Struct({
	timezone: Schema.String.pipe(
		Schema.check(
			Schema.makeFilter(
				(zone) => zone === "UTC" || Intl.supportedValuesOf("timeZone").includes(zone),
			),
		),
	),
	quietHours: Schema.NullOr(Schema.Struct({ start: ClockTime, end: ClockTime })),
	focus: Schema.NullOr(
		Schema.Struct({
			threads: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(64))),
			until: Schema.Int,
		}),
	),
});

interface HubAccountConfig {
	readonly accountId: string;
	readonly masterSecret: Uint8Array;
	readonly plan?: "free" | "paid";
	readonly r2?: R2BucketPort;
	readonly webSocketPairFactory?: WebSocketPairFactory;
	readonly channelGateway?: HubChannelGatewayServiceApi;
	readonly pushProviders?: PushProviderConfig;
	readonly pushEndpointPolicy?: PushEndpointPolicy;
}

interface HubAccount {
	readonly accountId: string;
	readonly durableObject: DurableObjectPort;
	readonly sealedRegistry: SealedRegistryService;
	readonly membership: MembershipServiceApi;
	readonly auth: AuthServiceApi;
	readonly passkeys: PasskeyServiceApi;
	readonly pairings: PairingServiceApi;
	readonly deviceCodes: DeviceCodeServiceApi;
	readonly recovery: RecoveryServiceApi;
	readonly directory: DirectoryServiceApi;
	readonly mailbox: MailboxServiceApi;
	readonly offerMailToHost: (hostId: string) => Effect.Effect<void, HubError>;
	readonly signalHost: (hostId: string | null, signal: HostSignal) => Effect.Effect<void>;
	readonly publishHostPush: (
		hostId: string,
		header: Readonly<Record<string, unknown>>,
		sealed: Uint8Array,
	) => Effect.Effect<HostPushOutcome, HubError>;
	readonly vapidPublicKey?: string;
	readonly placement: PlacementServiceApi;
	readonly blobs: BlobServiceApi;
	readonly eventIntake: EventIntakeServiceApi;
	readonly ingestShard: IngestShardServiceApi;
	readonly eventQueue: EventQueueServiceApi;
	readonly sentinel: SentinelServiceApi;
	readonly emailRoutes: InboundEmailRoutesServiceApi;
	readonly push: PushServiceApi;
	readonly keeper: SandboxKeeperServiceApi;
	readonly alarm: DurableAlarmServiceApi;
	readonly sockets: HubSocketsServiceApi;
	readonly channelBindings: ChannelBindingStoreApi;
	readonly r2?: R2BucketPort;
	readonly webSocketPairFactory?: WebSocketPairFactory;
	readonly channelGateway?: HubChannelGatewayServiceApi;
}

type HostSignal =
	| { readonly t: "events.held" }
	| { readonly t: "channels.offered"; readonly bindingId: string }
	| { readonly t: "log.head"; readonly seq: number; readonly hash: string };

type HostPushOutcome =
	| { readonly admitted: false; readonly reason: "no_active_subscriptions" }
	| {
			readonly admitted: true;
			readonly jobId: string;
			readonly notificationId: string;
			readonly disposition: string;
			readonly badge: number;
			readonly deliverAfter: number;
	  };

const PUSH_URGENCIES: ReadonlySet<string> = new Set(["urgent", "normal", "low"]);
const PUSH_GENERIC_TITLE = "Hudson";

function genericPushBody(kind: string, urgency: PushUrgency): string {
	if (kind === "question") return "Your agent has a question for you";
	if (urgency === "urgent") return "Your agent needs your attention";
	return "There is new activity from your agent";
}

function optionalHeaderString(
	header: Readonly<Record<string, unknown>>,
	key: string,
	max: number,
): string | undefined {
	const value = header[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length === 0 || value.length > max)
		throw hubError("invalid_request", 400, `Push header ${key} is invalid`);
	return value;
}

type AuthenticatedActor =
	| {
			readonly kind: "principal";
			readonly accountId: string;
			readonly principalId: string;
			readonly proof: VerifiedDpopProof;
			readonly authority: ResolvedPrincipalAuthority;
	  }
	| {
			readonly kind: "recovery";
			readonly accountId: string;
			readonly proof: VerifiedDpopProof;
			readonly recoveryKey: VerifiedRecoveryKey;
	  };

function parseJsonHeader<T>(
	raw: string | null,
	label: string,
	status: 400 | 401 = 401,
): Effect.Effect<T, HubError> {
	if (!raw) {
		return Effect.fail(hubError("unauthorized", status, `Missing ${label} header`));
	}
	return Effect.try({
		try: () => JSON.parse(raw) as T,
		catch: () =>
			hubError(
				status === 400 ? "invalid_request" : "unauthorized",
				status,
				`Invalid ${label} header`,
			),
	});
}

function extractVerifiedDpopProof(request: Request): Effect.Effect<VerifiedDpopProof, HubError> {
	return Effect.gen(function* () {
		const rawProof = request.headers.get("x-hudson-proof");
		const hJti = request.headers.get("x-hudson-dpop-jti");
		const hIat = request.headers.get("x-hudson-dpop-iat");
		const hHtm = request.headers.get("x-hudson-dpop-htm");
		const hHtu = request.headers.get("x-hudson-dpop-htu");
		const hThumbprint = request.headers.get("x-hudson-dpop-thumbprint");

		let proof: VerifiedDpopProof;
		if (rawProof !== null) {
			const parsed = yield* parseJsonHeader<Partial<VerifiedDpopProof>>(
				rawProof,
				"x-hudson-proof",
				401,
			);
			if (
				!parsed ||
				typeof parsed !== "object" ||
				typeof parsed.jti !== "string" ||
				!parsed.jti ||
				typeof parsed.thumbprint !== "string" ||
				!parsed.thumbprint ||
				typeof parsed.method !== "string" ||
				!parsed.method ||
				typeof parsed.uri !== "string" ||
				!parsed.uri ||
				typeof parsed.iat !== "number" ||
				!Number.isSafeInteger(parsed.iat)
			) {
				return yield* Effect.fail(
					hubError("invalid_dpop", 401, "Malformed trusted DPoP proof header"),
				);
			}
			const expiresAt =
				typeof parsed.expiresAt === "number" && Number.isSafeInteger(parsed.expiresAt)
					? parsed.expiresAt
					: parsed.iat + DPOP_CLOCK_WINDOW_SECONDS;
			proof = {
				thumbprint: parsed.thumbprint,
				jti: parsed.jti,
				method: parsed.method,
				uri: parsed.uri,
				iat: parsed.iat,
				expiresAt,
				...(typeof parsed.nonce === "string" ? { nonce: parsed.nonce } : {}),
				...(typeof parsed.ath === "string" ? { ath: parsed.ath } : {}),
			};
		} else if (hJti && hIat && hHtm && hHtu && hThumbprint) {
			const parsedIat = Number(hIat);
			if (!Number.isSafeInteger(parsedIat) || parsedIat < 0) {
				return yield* Effect.fail(
					hubError("invalid_dpop", 401, "Invalid x-hudson-dpop-iat header"),
				);
			}
			proof = {
				thumbprint: hThumbprint,
				jti: hJti,
				method: hHtm,
				uri: hHtu,
				iat: parsedIat,
				expiresAt: parsedIat + DPOP_CLOCK_WINDOW_SECONDS,
			};
		} else {
			return yield* Effect.fail(
				hubError("unauthorized", 401, "Missing trusted DPoP proof headers"),
			);
		}

		if (
			(hJti !== null && hJti !== proof.jti) ||
			(hThumbprint !== null && hThumbprint !== proof.thumbprint) ||
			(hHtm !== null && hHtm !== proof.method) ||
			(hHtu !== null && hHtu !== proof.uri) ||
			(hIat !== null && Number(hIat) !== proof.iat)
		) {
			return yield* Effect.fail(
				hubError("invalid_dpop", 401, "Mismatched trusted DPoP proof headers"),
			);
		}

		return proof;
	});
}

function parseJsonBody<T>(request: Request, label = "JSON body"): Effect.Effect<T, HubError> {
	return Effect.tryPromise({
		try: () => request.json() as Promise<T>,
		catch: () => hubError("invalid_request", 400, `Invalid ${label}`),
	});
}

function assertAdmin(
	actor: AuthenticatedActor,
): Effect.Effect<Extract<AuthenticatedActor, { readonly kind: "principal" }>, HubError> {
	if (actor.kind !== "principal") {
		return Effect.fail(
			hubError("forbidden", 403, "Recovery credentials cannot perform admin actions"),
		);
	}
	if (actor.authority.role !== "admin") {
		return Effect.fail(hubError("forbidden", 403, "Admin role required"));
	}
	return Effect.succeed(actor);
}

function createHubAccount(durableObject: DurableObjectPort, config: HubAccountConfig): HubAccount {
	initializeHubSchema(durableObject.storage.sql);

	const sealedRegistry = makeSealedRegistry(durableObject.storage, config.masterSecret);
	const auth = makeAuthService(durableObject.storage);
	const passkeys = makePasskeyService(durableObject.storage);
	const pairings = makePairingService(durableObject.storage);
	const deviceCodes = makeDeviceCodeService(durableObject.storage);
	const recovery = makeRecoveryService(durableObject.storage);
	const directory = makeDirectoryService(durableObject.storage);
	const mailbox = makeMailboxService(durableObject.storage);
	const placement = makePlacementService(durableObject.storage);
	const blobs = makeBlobService(durableObject.storage);
	const eventIntake = makeEventIntakeService(durableObject.storage, sealedRegistry, {
		accountId: config.accountId,
		...(config.r2 !== undefined ? { r2: config.r2 } : {}),
	});
	const ingestShard = makeIngestShardService(durableObject.storage);
	const alarm = makeDurableAlarmService(durableObject.storage);
	const eventQueue = makeEventQueueService(durableObject.storage, {
		...(config.r2 !== undefined ? { r2: config.r2 } : {}),
		onPendingR2Deletes: () => alarm.syncPlatformAlarm().pipe(Effect.asVoid, Effect.ignore),
	});
	const sentinel = makeSentinelService(durableObject.storage);
	const emailRoutes = makeInboundEmailRoutesService(durableObject.storage, eventIntake);
	const pushEndpointPolicy = config.pushEndpointPolicy ?? config.pushProviders?.endpointPolicy;
	const push = makePushService(durableObject.storage, pushEndpointPolicy);
	const keeper = makeSandboxKeeperService(durableObject.storage, sealedRegistry);
	const channelBindings = makeChannelBindingStore(
		durableObject.storage,
		sealedRegistry,
		config.accountId,
	);

	const pushTransport = makePushTransports({
		...config.pushProviders,
		...(pushEndpointPolicy !== undefined ? { endpointPolicy: pushEndpointPolicy } : {}),
	});
	const pushDelivery = Semaphore.makeUnsafe(1);
	const deliverPush = pushDelivery.withPermit(push.deliverDueJobs(pushTransport));
	alarm.registerRecovery({
		name: "push.delivery",
		nextDueAt: (nowMs) => push.nextDeliveryDueAt(nowMs),
		run: () => deliverPush.pipe(Effect.asVoid),
	});

	const publishHostPush = (
		hostId: string,
		header: Readonly<Record<string, unknown>>,
		sealed: Uint8Array,
	): Effect.Effect<HostPushOutcome, HubError> =>
		Effect.gen(function* () {
			const parsed = yield* Effect.try({
				try: () => {
					const notificationId = optionalHeaderString(header, "notificationId", 128);
					if (notificationId === undefined)
						throw hubError("invalid_request", 400, "Push header notificationId is required");
					const urgency = header.urgency ?? "normal";
					if (typeof urgency !== "string" || !PUSH_URGENCIES.has(urgency))
						throw hubError("invalid_request", 400, "Push header urgency is invalid");
					const ttl = header.ttlSeconds;
					if (ttl !== undefined && (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0))
						throw hubError("invalid_request", 400, "Push header ttlSeconds is invalid");
					const rawWraps = header.wraps ?? {};
					if (rawWraps === null || typeof rawWraps !== "object" || Array.isArray(rawWraps))
						throw hubError("invalid_request", 400, "Push header wraps is invalid");
					const wraps: Record<string, string> = {};
					for (const [principalId, wrap] of Object.entries(rawWraps)) {
						if (typeof wrap !== "string" || wrap.length === 0 || wrap.length > 512)
							throw hubError("invalid_request", 400, "Push header wraps is invalid");
						wraps[principalId] = wrap;
					}
					return {
						notificationId,
						urgency: urgency as PushUrgency,
						kind: optionalHeaderString(header, "kind", 32) ?? "agent",
						threadId: optionalHeaderString(header, "threadId", 128),
						collapseTag: optionalHeaderString(header, "collapseTag", 128),
						ttlSeconds: ttl as number | undefined,
						wraps,
					};
				},
				catch: (error) =>
					error instanceof HubError
						? error
						: hubError("invalid_request", 400, "Push header is invalid"),
			});
			if (sealed.byteLength === 0)
				return yield* Effect.fail(
					hubError("invalid_request", 400, "Host agent push requires sealed bytes"),
				);
			if (parsed.threadId !== undefined) {
				const placed = yield* placement.getPlacement(parsed.threadId);
				if (placed && placed.hostId !== hostId)
					return yield* Effect.fail(hubError("fenced", 409, "Thread is placed on another host"));
			}
			const subscriptions = yield* push.listActiveSubscriptions();
			if (subscriptions.length === 0)
				return { admitted: false, reason: "no_active_subscriptions" } as const;
			const preferences = yield* push.preferences();
			const admittedAt = yield* Clock.currentTimeMillis;
			const decision = yield* push.admitNotification({
				...(preferences.quietHours
					? { quietHours: { ...preferences.quietHours, timezone: preferences.timezone } }
					: {}),
				...(preferences.focus && preferences.focus.until > admittedAt
					? { focusedThreads: new Set(preferences.focus.threads) }
					: {}),
				notificationId: parsed.notificationId,
				hostId,
				...(parsed.threadId !== undefined ? { threadId: parsed.threadId } : {}),
				kind: "agent",
				urgency: parsed.urgency,
				...(parsed.collapseTag !== undefined ? { collapseTag: parsed.collapseTag } : {}),
				title: PUSH_GENERIC_TITLE,
				body: genericPushBody(parsed.kind, parsed.urgency),
				sealed,
				wraps: parsed.wraps,
				...(parsed.ttlSeconds !== undefined ? { ttlSeconds: parsed.ttlSeconds } : {}),
				plan: config.plan ?? "paid",
			});
			const nowMs = yield* Clock.currentTimeMillis;
			if (decision.disposition === "deliver_inline" && decision.deliverAfter <= nowMs)
				yield* deliverPush.pipe(Effect.ignore);
			yield* alarm.syncPlatformAlarm().pipe(Effect.ignore);
			return {
				admitted: true,
				jobId: decision.jobId,
				notificationId: decision.notificationId,
				disposition: decision.disposition,
				badge: decision.badge,
				deliverAfter: decision.deliverAfter,
			} as const;
		});

	let mailSeq = 0;
	const offerMail = (ws: WebSocketPort, attachment: HubWebSocketAttachment) =>
		Effect.gen(function* () {
			if (!attachment.hostId || attachment.connectionRole === "listener") return;
			const items = yield* mailbox.offerPendingForHost({
				hostId: attachment.hostId,
				connId: attachment.conn,
			});
			for (const item of items) {
				mailSeq += 1;
				ws.send(
					encodeHubBinaryFrame({
						kind: "MAIL_ITEM",
						seq: mailSeq,
						requestId: item.requestId,
						sealed: item.sealed,
					}),
				);
			}
		});
	const sendDirectory = (
		ws: WebSocketPort,
		attachment: HubWebSocketAttachment,
		since: number | undefined,
		pushed = false,
	) =>
		Effect.gen(function* () {
			const result = yield* directory.subscribe(since !== undefined ? { since } : {});
			if (result.kind === "delta") {
				if (pushed && result.shells.length === 0) return;
				ws.send(
					encodeHubBinaryFrame({
						kind: "DIR_CHANGES",
						dirRev: result.dirRev,
						shells: result.shells,
					}),
				);
			} else {
				ws.send(
					encodeHubBinaryFrame({
						kind: "DIR_SNAPSHOT",
						header: {
							dirRev: result.dirRev,
							tombstoneFloor: result.tombstoneFloor,
							remainder: result.remainderByHost,
						},
						shells: result.shells,
					}),
				);
			}
			sockets.setAttachment(ws, {
				...attachment,
				dirSub: {
					...attachment.dirSub,
					since: result.dirRev,
					liveEvery: attachment.dirSub?.liveEvery ?? hubDirectoryLiveIntervalsMs[1],
					watching: true,
				},
			});
		});
	const offerMailToHost = (hostId: string) =>
		Effect.forEach(
			sockets
				.listReadyPeers()
				.filter(
					(peer) =>
						peer.attachment.hostId === hostId && peer.attachment.connectionRole !== "listener",
				),
			(peer) => offerMail(peer.ws, peer.attachment),
			{ discard: true },
		);

	const signalHost = (hostId: string | null, signal: HostSignal) =>
		Effect.forEach(
			sockets
				.listReadyPeers()
				.filter(
					(peer) =>
						peer.attachment.hostId !== undefined &&
						peer.attachment.connectionRole !== "listener" &&
						(hostId === null || peer.attachment.hostId === hostId),
				),
			(peer) => Effect.try(() => peer.ws.send(JSON.stringify(signal))).pipe(Effect.ignore),
			{ discard: true },
		);

	const sockets = makeHubSocketsService(durableObject, {
		accountId: config.accountId,
		plan: config.plan ?? "paid",
		blobRelayAvailable: config.r2 !== undefined,
		auth,
		buildReady: (authority, attachment) =>
			Effect.gen(function* () {
				const head = (yield* membership.getHead(config.accountId)) ?? { seq: 0, hash: "" };
				const dirRev = yield* directory.getDirectoryRev();
				const attestations = yield* membership.listAttestations(config.accountId);
				if (authority.hostId && attachment.connectionRole !== "listener") {
					const shells = yield* directory.countHostShells(authority.hostId);
					const mail = yield* mailbox.countPendingForHost(authority.hostId);
					const held = yield* eventQueue.countHeldForHost(authority.hostId);
					return { head, dirRev, attestations, shells, mail, held };
				}
				return { head, dirRev, attestations };
			}),
		onBinaryFrame: (ws, attachment, frame) =>
			Effect.gen(function* () {
				if (frame.kind === "DIR_PUT" && attachment.hostId) {
					yield* directory.putShells({
						ownerHostId: attachment.hostId,
						shells: frame.shells,
						verifyPlacement: placement.isEpochCurrent,
					});
					ws.send(encodeHubBinaryFrame({ kind: "DIR_ACK", put: frame.put }));
					for (const peer of sockets.listReadyPeers())
						if (peer.attachment.dirSub?.watching && peer.ws !== ws)
							yield* sendDirectory(
								peer.ws,
								peer.attachment,
								peer.attachment.dirSub.since,
								true,
							).pipe(Effect.catchCause(() => Effect.void));
					return;
				}
				if (frame.kind === "DIR_SUB") {
					const since = typeof frame.header.since === "number" ? frame.header.since : undefined;
					yield* sendDirectory(ws, sockets.getAttachment(ws) ?? attachment, since);
					return;
				}
				if (frame.kind === "DIR_PAGE") {
					const paged = yield* directory.pageHost({
						hostId: frame.host,
						beforeSortMinute: frame.before,
						beforeThreadId: frame.thread,
						limit: frame.limit,
					});
					ws.send(
						encodeHubBinaryFrame({
							kind: "DIR_PAGE_REPLY",
							shells: paged.shells,
							remaining: paged.remaining,
						}),
					);
					return;
				}
				if (frame.kind === "DIR_LIVE" && attachment.hostId) {
					const peers = sockets.listReadyPeers().map((p) => ({
						ws: p.ws,
						watching: p.attachment.dirSub?.watching === true,
					}));
					yield* directory.relayLive({
						ownerHostId: attachment.hostId,
						liveBytes: frame.live,
						watchers: peers,
					});
					return;
				}
				if (frame.kind === "PUSH" && attachment.hostId) {
					yield* publishHostPush(attachment.hostId, frame.header, frame.sealed).pipe(Effect.ignore);
					return;
				}
				if (frame.kind === "MAIL_PUT") {
					const outcome = yield* mailbox.putMail({
						hostId: frame.host,
						requestId: frame.requestId,
						senderPrincipal: attachment.principal,
						audience: "host",
						...(frame.thread ? { threadId: frame.thread } : {}),
						sealed: frame.sealed,
					});
					if (outcome.kind === "queued") yield* offerMailToHost(frame.host);
					return;
				}
				if (frame.kind === "MAIL_ACK" && attachment.hostId) {
					const acked = yield* mailbox
						.ackMail({
							hostId: attachment.hostId,
							connId: attachment.conn,
							requestId: frame.requestId,
							status: frame.status,
						})
						.pipe(Effect.option);
					if (acked._tag === "Some") yield* offerMail(ws, attachment);
				}
			}),
		onReady: (ws, attachment) => offerMail(ws, attachment),
	});

	const membership = makeMembershipService(durableObject.storage, {
		onPrincipalsRevoked: (principalIds) =>
			Effect.gen(function* () {
				yield* sockets.evictPrincipals(principalIds);
				for (const principalId of principalIds) {
					yield* push
						.disableSubscriptionsForPrincipal(principalId, "principal_revoked")
						.pipe(Effect.ignore);
				}
			}),
	});

	alarm.registerRecovery({
		name: "event_queue.r2_delete_retry",
		nextDueAt: () => eventQueue.nextPendingR2DeleteDueAt(),
		run: () => eventQueue.drainPendingR2Deletes().pipe(Effect.asVoid),
	});

	let redeliverySignalledAt = 0;
	alarm.registerRecovery({
		name: "event_queue.redelivery_signal",
		nextDueAt: (nowMs) =>
			queryOne<{ due: number | null }>(
				durableObject.storage.sql,
				`SELECT MIN(next_attempt_at) AS due FROM event_queue
				 WHERE state = 'queued' AND next_attempt_at > ? AND expires_at > ?`,
				redeliverySignalledAt,
				nowMs,
			)?.due ?? undefined,
		run: () =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const hosts = queryAll<{ host_id: string }>(
					durableObject.storage.sql,
					`SELECT DISTINCT host_id FROM event_queue
					 WHERE state = 'queued' AND next_attempt_at > ? AND next_attempt_at <= ? AND expires_at > ?`,
					redeliverySignalledAt,
					nowMs,
					nowMs,
				);
				redeliverySignalledAt = nowMs;
				yield* Effect.forEach(hosts, (row) => signalHost(row.host_id, { t: "events.held" }), {
					discard: true,
				});
			}),
	});

	alarm.registerJob("expiry.sweep", {
		kind: "external",
		run: () =>
			Effect.gen(function* () {
				yield* auth.pruneExpiredNonces().pipe(Effect.ignore);
				yield* passkeys.pruneExpiredReplays().pipe(Effect.ignore);
				yield* pairings.pruneExpired().pipe(Effect.ignore);
				yield* directory.purgeExpiredTombstones().pipe(Effect.ignore);
				yield* mailbox.expirePendingMail().pipe(Effect.ignore);
				yield* eventQueue.expireEvents().pipe(Effect.ignore);
				yield* sealedRegistry.pruneExpired().pipe(Effect.ignore);
				yield* sockets.expirePendingConnections().pipe(Effect.ignore);
				return undefined;
			}),
	});

	return {
		accountId: config.accountId,
		durableObject,
		sealedRegistry,
		membership,
		auth,
		passkeys,
		pairings,
		deviceCodes,
		recovery,
		directory,
		mailbox,
		offerMailToHost,
		signalHost,
		publishHostPush,
		...(config.pushProviders?.webPush !== undefined
			? { vapidPublicKey: config.pushProviders.webPush.vapidPublicKey }
			: {}),
		placement,
		blobs,
		eventIntake,
		ingestShard,
		eventQueue,
		sentinel,
		emailRoutes,
		push,
		keeper,
		alarm,
		sockets,
		channelBindings,
		...(config.r2 !== undefined ? { r2: config.r2 } : {}),
		...(config.webSocketPairFactory !== undefined
			? { webSocketPairFactory: config.webSocketPairFactory }
			: {}),
		...(config.channelGateway !== undefined ? { channelGateway: config.channelGateway } : {}),
	};
}

export class AccountHub {
	readonly account: HubAccount;

	constructor(durableObject: DurableObjectPort, config: HubAccountConfig) {
		this.account = createHubAccount(durableObject, config);
	}

	fetch(request: Request): Promise<Response> {
		return Effect.runPromise(this.handleFetch(request));
	}

	webSocketMessage(ws: WebSocketPort, message: string | ArrayBuffer | Uint8Array): Promise<void> {
		return Effect.runPromise(
			this.account.sockets.handleMessage(ws, message).pipe(
				Effect.catch((error) =>
					Effect.sync(() => {
						if (error.code === "payload_too_large") {
							ws.close(1009, "message_too_big");
						} else if (
							error.code === "forbidden" ||
							error.code === "unauthorized" ||
							error.code === "revoked"
						) {
							ws.close(1008, error.code);
						}
					}),
				),
				Effect.catchCause(() => Effect.void),
			),
		);
	}

	webSocketClose(ws: WebSocketPort, code: number): Promise<void> {
		return Effect.runPromise(this.account.sockets.handleClose(ws, code));
	}

	webSocketError(ws: WebSocketPort): Promise<void> {
		return Effect.runPromise(this.account.sockets.handleError(ws));
	}

	alarm(info?: { readonly retryCount?: number }): Promise<void> {
		return Effect.runPromise(this.account.alarm.runAlarm(info).pipe(Effect.asVoid));
	}

	handleFetch(request: Request): Effect.Effect<Response> {
		const hub = this.account;

		const requireAuthenticatedRequest = (
			req: Request,
			options?: {
				readonly expectedAccountId?: string;
				readonly requireNonce?: boolean;
				readonly consumeProof?: boolean;
				readonly allowRecovery?: boolean;
			},
		): Effect.Effect<AuthenticatedActor, HubError> =>
			Effect.gen(function* () {
				const accountHeader = req.headers.get("x-hudson-account");
				const isRecovery = req.headers.get("x-hudson-recovery") === "1";

				if (isRecovery) {
					if (!options?.allowRecovery) {
						return yield* Effect.fail(
							hubError("forbidden", 403, "Bare recovery credentials are not allowed on this route"),
						);
					}
					if (!accountHeader || accountHeader !== hub.accountId) {
						return yield* Effect.fail(hubError("forbidden", 403, "Account mismatch"));
					}
					if (
						options.expectedAccountId !== undefined &&
						options.expectedAccountId !== accountHeader
					) {
						return yield* Effect.fail(hubError("forbidden", 403, "Account mismatch"));
					}
					const proof = yield* extractVerifiedDpopProof(req);
					// invariant(AD-16): consume bare-DPoP proof atomically before serving recovery data
					yield* hub.auth.consumeDpopProof({ proof, requireNonce: false });
					const recoveryKey = yield* hub.recovery.verifyRecoveryKeyThumbprint({
						accountId: accountHeader,
						thumbprint: proof.thumbprint,
					});
					return {
						kind: "recovery" as const,
						accountId: accountHeader,
						proof,
						recoveryKey,
					};
				}

				const principalHeader = req.headers.get("x-hudson-principal");
				if (!accountHeader || !principalHeader) {
					return yield* Effect.fail(
						hubError("unauthorized", 401, "Missing trusted authentication headers"),
					);
				}
				if (accountHeader !== hub.accountId) {
					return yield* Effect.fail(hubError("forbidden", 403, "Account mismatch"));
				}
				if (
					options?.expectedAccountId !== undefined &&
					options.expectedAccountId !== accountHeader
				) {
					return yield* Effect.fail(hubError("forbidden", 403, "Account mismatch"));
				}
				const proof = yield* extractVerifiedDpopProof(req);
				const epochHeader = req.headers.get("x-hudson-token-epoch");
				let expectedEpoch: number | undefined;
				if (epochHeader !== null) {
					const parsedEpoch = Number(epochHeader);
					if (!Number.isSafeInteger(parsedEpoch) || parsedEpoch < 1) {
						return yield* Effect.fail(
							hubError("invalid_token", 401, "Invalid x-hudson-token-epoch header"),
						);
					}
					expectedEpoch = parsedEpoch;
				}
				// invariant(AD-16): enforce atomic DPoP replay protection and live authority check on every authenticated route
				if (options?.consumeProof !== false) {
					yield* hub.auth.consumeDpopProof({
						proof,
						requireNonce: options?.requireNonce ?? false,
					});
				}
				const authority = yield* hub.auth.resolveLiveAuthority({
					accountId: accountHeader,
					principalId: principalHeader,
					thumbprint: proof.thumbprint,
					...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
				});
				return {
					kind: "principal" as const,
					accountId: accountHeader,
					principalId: principalHeader,
					proof,
					authority,
				};
			});

		const requireDpopOnlyGuest = (
			req: Request,
		): Effect.Effect<{ readonly accountId: string; readonly proof: VerifiedDpopProof }, HubError> =>
			Effect.gen(function* () {
				const accountHeader = req.headers.get("x-hudson-account");
				if (accountHeader !== null && accountHeader !== hub.accountId) {
					return yield* Effect.fail(hubError("forbidden", 403, "Account mismatch"));
				}
				const proof = yield* extractVerifiedDpopProof(req);
				yield* hub.auth.consumeDpopProof({ proof, requireNonce: false });
				return { accountId: hub.accountId, proof };
			});

		return Effect.gen(function* () {
			const url = new URL(request.url);
			const path = url.pathname;
			const accountHeader = request.headers.get("x-hudson-account");

			if (path === "/v1/register" && request.method === "POST") {
				const body = yield* parseJsonBody<{ readonly entries?: readonly unknown[] }>(request);
				const result = yield* hub.membership.registerGenesis({
					entries: body.entries ?? [],
					...(accountHeader !== null ? { expectedAccountId: accountHeader } : {}),
				});
				return jsonNoStore(
					{
						account: result.accountId,
						head: result.head,
					},
					201,
				);
			}

			if (
				(path === "/v1/passkeys/discover" || path === "/v1/passkeys/discover/verify") &&
				request.method === "POST"
			) {
				if (!accountHeader || accountHeader !== hub.accountId) {
					return hubErrorResponse(hubError("forbidden", 403, "Missing or mismatched account"));
				}
				const expiresHeader = request.headers.get("x-hudson-passkey-expires");
				const expiresAt = expiresHeader !== null ? Number(expiresHeader) : Number.NaN;
				if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
					return hubErrorResponse(
						hubError("invalid_request", 400, "Missing or invalid x-hudson-passkey-expires"),
					);
				}
				const body = yield* parseJsonBody<{
					readonly challenge?: string;
					readonly credId?: string;
					readonly assertion?: WebAuthnAssertion & {
						readonly id?: string;
						readonly rawId?: string;
					};
					readonly simpleWebAuthnResponse?: Parameters<
						PasskeyServiceApi["verifyAndRecordAssertion"]
					>[0]["simpleWebAuthnResponse"];
				}>(request);
				const credId = body.credId ?? body.assertion?.id ?? body.assertion?.rawId;
				if (!body.challenge || !credId || !body.assertion) {
					return hubErrorResponse(
						hubError("invalid_request", 400, "Missing passkey challenge, credId, or assertion"),
					);
				}
				const verified = yield* hub.passkeys.verifyAndRecordAssertion({
					accountId: hub.accountId,
					origin: url.origin,
					rpId: url.hostname,
					challenge: body.challenge,
					expiresAt,
					credId,
					assertion: body.assertion,
					...(body.simpleWebAuthnResponse !== undefined
						? { simpleWebAuthnResponse: body.simpleWebAuthnResponse }
						: {}),
				});
				return jsonNoStore(
					{
						verified: true,
						account: hub.accountId,
						credId: verified.credId,
						newSignCount: verified.newSignCount,
					},
					200,
				);
			}

			if (path === "/_internal/authority/check" && request.method === "POST") {
				const actor = yield* requireAuthenticatedRequest(request);
				if (actor.kind !== "principal") {
					return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
				}
				return jsonNoStore(
					{
						ok: true,
						principalId: actor.authority.principal,
						kind: actor.authority.kind,
						role: actor.authority.role,
						epoch: actor.authority.epoch,
						...(actor.authority.hostId !== undefined ? { hostId: actor.authority.hostId } : {}),
					},
					200,
				);
			}

			const internalHostMatch = /^\/_internal\/hosts\/([^/]+)$/u.exec(path);
			if (internalHostMatch?.[1] && request.method === "GET") {
				const targetHostId = decodeURIComponent(internalHostMatch[1]);
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const hostInfo = yield* runTx(hub.durableObject.storage, () => {
					const row = queryOne<{
						principal_id: string;
						host_id: string;
						kx_jwk: string;
						epoch: number;
						not_after: number | null;
					}>(
						hub.durableObject.storage.sql,
						`SELECT principal_id, host_id, kx_jwk, epoch, not_after
						 FROM principals
						 WHERE kind = 'host' AND host_id = ? AND revoked_at IS NULL
						 LIMIT 1`,
						targetHostId,
					);
					if (!row || (row.not_after !== null && row.not_after <= nowSeconds)) {
						return undefined;
					}
					return {
						principalId: row.principal_id,
						hostId: row.host_id,
						kx: JSON.parse(row.kx_jwk) as P256PublicJwk,
						epoch: row.epoch,
					};
				});
				if (!hostInfo) {
					return hubErrorResponse(hubError("not_found", 404, "Active host not found in account"));
				}
				return jsonNoStore({ ok: true, ...hostInfo }, 200);
			}

			if (path === "/_internal/placements/verify" && request.method === "GET") {
				const hostId = url.searchParams.get("host");
				const epochParam = url.searchParams.get("epoch");
				const threadId = url.searchParams.get("thread");
				const targetParam = url.searchParams.get("target");
				const epoch = epochParam !== null ? Number(epochParam) : Number.NaN;
				if (!hostId || !Number.isSafeInteger(epoch) || epoch < 1) {
					return hubErrorResponse(
						hubError("invalid_request", 400, "Missing host or positive integer epoch"),
					);
				}
				// invariant(AD-32/P1-6): require an explicit threadId (or target-matched placement) so an unrelated thread on the same host cannot authorize a channel target takeover.
				const normalizedTarget =
					targetParam && targetParam.trim().length > 0
						? normalizeMoveTargetKey(targetParam)
						: undefined;
				const matched = yield* runTx(hub.durableObject.storage, () => {
					if (!threadId) return undefined;
					const row = queryOne<{
						thread_id: string;
						host_id: string;
						epoch: number;
						state: string;
						row_json: string;
					}>(
						hub.durableObject.storage.sql,
						`SELECT thread_id, host_id, epoch, state, row_json
						 FROM placements
						 WHERE thread_id = ? AND host_id = ? AND epoch = ? AND state = 'settled'
						 LIMIT 1`,
						threadId,
						hostId,
						epoch,
					);
					if (!row) return undefined;
					if (normalizedTarget !== undefined) {
						try {
							const parsed = JSON.parse(row.row_json) as { readonly targetKey?: unknown };
							if (
								typeof parsed.targetKey !== "string" ||
								parsed.targetKey.length === 0 ||
								normalizeMoveTargetKey(parsed.targetKey) !== normalizedTarget
							) {
								return undefined;
							}
						} catch {
							return undefined;
						}
					}
					return row;
				});
				return jsonNoStore(
					{
						ok: true,
						verified: matched !== undefined,
						...(matched !== undefined
							? {
									placement: {
										threadId: matched.thread_id,
										hostId: matched.host_id,
										epoch: matched.epoch,
										state: matched.state,
									},
								}
							: {}),
					},
					200,
				);
			}

			if (path === "/_internal/hosts/signal" && request.method === "POST") {
				const body = yield* parseJsonBody<{
					readonly bindingId?: unknown;
					readonly hostId?: unknown;
				}>(request);
				if (typeof body.bindingId !== "string" || body.bindingId.length === 0)
					return hubErrorResponse(hubError("invalid_request", 400, "Missing binding id"));
				yield* hub.signalHost(typeof body.hostId === "string" ? body.hostId : null, {
					t: "channels.offered",
					bindingId: body.bindingId,
				});
				return new Response(null, { status: 204 });
			}

			if (path === "/_internal/channels/host" && request.method === "POST") {
				const body = yield* parseJsonBody<{
					readonly target?: {
						readonly kind: "chief" | "manager";
						readonly projectId?: string;
					};
					readonly bindingId?: string;
				}>(request);
				if (!body.target) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing channel target"));
				}
				const target =
					body.target.kind === "manager" && body.target.projectId
						? ({ kind: "manager", projectId: body.target.projectId } as const)
						: ({ kind: "chief" } as const);
				const hostId = yield* hub.channelBindings.resolveHostForTarget(target, body.bindingId);
				return jsonNoStore({ hostId }, 200);
			}

			if (path === "/v1/token" && request.method === "POST") {
				const actor = yield* requireAuthenticatedRequest(request);
				if (actor.kind !== "principal") {
					return hubErrorResponse(hubError("forbidden", 403, "Invalid token principal"));
				}
				return jsonNoStore(actor.authority, 200);
			}

			if (path === "/v1/hub/ticket" && request.method === "POST") {
				yield* requireAuthenticatedRequest(request);
				return new Response(null, { status: 204 });
			}

			if (path === "/v1/ws" || path === "/v1/hub") {
				const ticket = yield* parseJsonHeader<HubTicketClaims>(
					request.headers.get("x-hudson-socket-ticket"),
					"x-hudson-socket-ticket",
					401,
				);
				const bootClaim = request.headers.get("x-hudson-boot-claim") === "1";
				const pair = hub.webSocketPairFactory
					? hub.webSocketPairFactory()
					: defaultWebSocketPairFactory();
				if (!pair) {
					return hubErrorResponse(
						hubError("unavailable", 503, "WebSocketPair factory is unavailable in this runtime"),
					);
				}
				yield* hub.sockets.acceptSocket({
					ws: pair.server,
					ticket,
					bootClaim,
				});
				return makeWebSocketUpgradeResponse(
					pair.client,
					new Headers({ "sec-websocket-protocol": HUB_SUBPROTOCOL }),
				);
			}

			if (path === "/v1/cmd" && request.method === "POST") {
				const actor = yield* requireAuthenticatedRequest(request);
				if (actor.kind !== "principal") {
					return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
				}
				const body = yield* parseJsonBody<{
					readonly host?: string;
					readonly requestId?: string;
					readonly thread?: string;
					readonly sealed?: string;
				}>(request, "command JSON");
				if (!body.host || !body.requestId || !body.sealed) {
					return hubErrorResponse(
						hubError("invalid_request", 400, "Missing host, requestId, or sealed"),
					);
				}
				const sealedBytes = yield* Effect.try({
					try: () => base64UrlDecode(body.sealed as string),
					catch: () => hubError("invalid_request", 400, "Invalid base64url sealed payload"),
				});
				const outcome = yield* hub.mailbox.putMail({
					hostId: body.host,
					requestId: body.requestId,
					senderPrincipal: actor.principalId,
					audience: "host",
					...(body.thread !== undefined ? { threadId: body.thread } : {}),
					sealed: sealedBytes,
				});
				if (outcome.kind === "settled") {
					return jsonNoStore(outcome, 200);
				}
				if (outcome.kind === "queued") yield* hub.offerMailToHost(body.host);
				return jsonNoStore({ host: body.host, requestId: body.requestId, queued: true }, 202);
			}

			if (path === "/__hudson/mail/receipt" && request.method === "GET") {
				const principalHeader = request.headers.get("x-hudson-principal");
				const kidHeader = request.headers.get("x-hudson-kid");
				if (accountHeader && principalHeader && kidHeader) {
					yield* hub.auth.resolveLiveAuthority({
						accountId: accountHeader,
						principalId: principalHeader,
						thumbprint: kidHeader,
					});
				}
				const host = url.searchParams.get("host");
				const requestId = url.searchParams.get("requestId");
				if (!host || !requestId) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing host or requestId"));
				}
				const receipt = yield* hub.mailbox.lookupReceipt({ hostId: host, requestId });
				if (receipt.state === "settled") return jsonNoStore(receipt.receipt, 200);
				if (receipt.state === "pending") return jsonNoStore({ queued: true }, 202);
				return hubErrorResponse(hubError("not_found", 404, "Mail receipt not found"));
			}

			if (path === "/internal/connector-callback/recipient" && request.method === "POST") {
				const body = yield* parseJsonBody<{ readonly host?: string }>(request);
				if (!body.host) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing host"));
				}
				const enrollment = yield* hub.auth.getNoiseEnrollment(hub.accountId, body.host);
				if (!enrollment) {
					return hubErrorResponse(hubError("not_found", 404, "Host not found"));
				}
				return jsonNoStore({ id: enrollment.principalId, kx: enrollment.kxJwk }, 200);
			}

			if (path === "/internal/connector-callback" && request.method === "POST") {
				const body = yield* parseJsonBody<{
					readonly host?: string;
					readonly state?: string;
					readonly recipient?: string;
					readonly sealed?: string;
				}>(request);
				if (!body.host || !body.state || !body.recipient || !body.sealed) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing callback fields"));
				}
				const sealedBytes = yield* Effect.try({
					try: () => base64UrlDecode(body.sealed as string),
					catch: () => hubError("invalid_request", 400, "Invalid sealed callback payload"),
				});
				const deposited = yield* hub.mailbox.putConnectorCallback({
					hostId: body.host,
					state: body.state,
					recipientId: body.recipient,
					sealed: sealedBytes,
				});
				return jsonNoStore(deposited, 202);
			}

			const emailEventMatch = /^\/__hudson\/events\/email\/([^/]+)$/u.exec(path);
			if (emailEventMatch?.[1] && request.method === "POST") {
				const hookId = emailEventMatch[1];
				const hook = yield* hub.eventIntake.getHook(hookId);
				if (!hook?.active) {
					return hubErrorResponse(hubError("not_found", 404, "Email hook not found"));
				}
				const rawBody = yield* Effect.tryPromise({
					try: async () => new Uint8Array(await request.arrayBuffer()),
					catch: () => hubError("invalid_request", 400, "Failed reading email body"),
				});
				if (rawBody.byteLength > hook.maxBodyBytes) {
					return hubErrorResponse(hubError("payload_too_large", 413, "Email body exceeds limit"));
				}
				const enrollment = yield* hub.auth.getNoiseEnrollment(hub.accountId, hook.hostId);
				if (!enrollment) {
					return hubErrorResponse(
						hubError("unavailable", 503, "Target host noise enrollment not found"),
					);
				}
				const recipientKey = yield* Effect.tryPromise({
					try: () =>
						crypto.subtle.importKey(
							"jwk",
							{ kty: "EC", crv: "P-256", x: enrollment.kxJwk.x, y: enrollment.kxJwk.y },
							{ name: "ECDH", namedCurve: "P-256" },
							true,
							[],
						),
					catch: () => hubError("crypto_error", 500, "Failed importing host HPKE key"),
				});
				const fromHeader = request.headers.get("x-hudson-email-from") ?? "";
				const toHeader = request.headers.get("x-hudson-email-to") ?? hookId;
				const ingested = yield* hub.eventIntake.ingestEmail({
					accountId: hub.accountId,
					hook,
					envelope: {
						from: fromHeader,
						to: toHeader,
						headers: request.headers,
					},
					rawMime: rawBody,
					recipientPublicKey: recipientKey,
				});
				if (!ingested.duplicate) yield* hub.signalHost(hook.hostId, { t: "events.held" });
				const folded = yield* hub.ingestShard.foldDelivery({
					shardId: `email:${hookId}`,
					hookId,
					sourceRevision: hook.sourceRevision,
					groupId: `email:${fromHeader || "unknown"}`,
					urgency: "routine",
					title: `Email to ${toHeader}`,
				});
				return jsonNoStore(
					{
						accepted: true,
						duplicate: ingested.duplicate,
						hookId,
						deliveryId: ingested.deliveryId,
						eventIds: ingested.eventIds,
						pendingCount: folded.pendingCount,
					},
					202,
				);
			}

			const hookMatch = /^\/h\/([^/]+)(?:(?:\/otlp)?\/v1\/(logs|traces))?$/u.exec(path);
			if (hookMatch?.[1] && (request.method === "POST" || request.method === "GET")) {
				const token = hookMatch[1];
				const otlpSignal = hookMatch[2];
				const hook = yield* hub.eventIntake.getHookByTokenDigest(hookTokenDigest(token));
				if (!hook) {
					return hubErrorResponse(hubError("not_found", 404, "Event hook not found"));
				}
				const rawBody =
					request.method === "GET"
						? new Uint8Array(0)
						: yield* Effect.tryPromise({
								try: async () => new Uint8Array(await request.arrayBuffer()),
								catch: () => hubError("invalid_request", 400, "Failed reading webhook body"),
							});
				if (otlpSignal || hook.provider === "otlp" || hook.sourceKind === "otlp") {
					if (hook.provider !== "otlp" && hook.sourceKind !== "otlp") {
						return hubErrorResponse(
							hubError("unauthorized", 401, "OTLP endpoint is only valid for OTLP hooks"),
						);
					}
					// invariant(R11): OTLP hooks verify bearer secret in constant time on both /v1/logs|traces and bare /h/:token
					const bearerValid = yield* hub.eventIntake.verifyOtlpBearer({ hook, request });
					if (!bearerValid) {
						return hubErrorResponse(
							hubError("unauthorized", 401, "Missing or invalid OTLP bearer token"),
						);
					}
					if (rawBody.byteLength > hook.maxBodyBytes) {
						return hubErrorResponse(hubError("payload_too_large", 413, "OTLP body exceeds limit"));
					}
					const enrollment = yield* hub.auth.getNoiseEnrollment(hub.accountId, hook.hostId);
					const recipientKey = enrollment
						? yield* Effect.tryPromise({
								try: () =>
									crypto.subtle.importKey(
										"jwk",
										{ kty: "EC", crv: "P-256", x: enrollment.kxJwk.x, y: enrollment.kxJwk.y },
										{ name: "ECDH", namedCurve: "P-256" },
										true,
										[],
									),
								catch: () => hubError("crypto_error", 500, "Failed importing host HPKE key"),
							})
						: undefined;
					const resolvedSignal: "logs" | "traces" = otlpSignal === "traces" ? "traces" : "logs";
					const ingested = yield* hub.eventIntake.ingestOtlp({
						accountId: hub.accountId,
						hook,
						request,
						rawBody,
						signal: resolvedSignal,
						...(recipientKey !== undefined ? { recipientPublicKey: recipientKey } : {}),
					});
					if (ingested.eventIds.length > 0)
						yield* hub.signalHost(hook.hostId, { t: "events.held" });
					const folded = yield* hub.ingestShard.foldDelivery({
						shardId: `otlp:${hook.hookId}`,
						hookId: hook.hookId,
						sourceRevision: hook.sourceRevision,
						groupId: `otlp:${resolvedSignal}`,
						urgency: "routine",
						title: `OTLP ${resolvedSignal} (${rawBody.byteLength}B)`,
					});
					return jsonNoStore(
						{
							disposition: "accepted",
							hookId: hook.hookId,
							signal: resolvedSignal,
							eventIds: ingested.eventIds,
							pendingCount: folded.pendingCount,
							wakeRequired: folded.wakeRequired,
						},
						202,
					);
				}
				const enrollment = yield* hub.auth.getNoiseEnrollment(hub.accountId, hook.hostId);
				if (!enrollment) {
					return hubErrorResponse(
						hubError("unavailable", 503, "Target host noise enrollment not found"),
					);
				}
				const recipientKey = yield* Effect.tryPromise({
					try: () =>
						crypto.subtle.importKey(
							"jwk",
							{ kty: "EC", crv: "P-256", x: enrollment.kxJwk.x, y: enrollment.kxJwk.y },
							{ name: "ECDH", namedCurve: "P-256" },
							true,
							[],
						),
					catch: () => hubError("crypto_error", 500, "Failed importing host HPKE key"),
				});
				const sealedSecrets = yield* hub.eventIntake.openHookSecrets(hook.hookId);
				const secretString =
					sealedSecrets.secret ??
					sealedSecrets.signingSecret ??
					sealedSecrets.webhookSecret ??
					(typeof hook.config.secret === "string" && hook.config.secret.length > 0
						? hook.config.secret
						: undefined);
				const secretBuf = secretString
					? toOwnedBytes(new TextEncoder().encode(secretString))
					: undefined;
				const credentials: VerifiedSource[] = secretBuf
					? [{ secret: secretBuf, config: hook.config }]
					: [];
				const result = yield* hub.eventIntake
					.receiveWebhook({
						accountId: hub.accountId,
						hookId: hook.hookId,
						token,
						request,
						rawBody,
						credentials,
						recipientPublicKey: recipientKey,
					})
					.pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (secretBuf) zeroize(secretBuf);
							}),
						),
					);
				if (result.disposition === "accepted")
					yield* hub.signalHost(hook.hostId, { t: "events.held" });
				if (result.response) {
					return result.response;
				}
				return jsonNoStore(
					{
						disposition: result.disposition,
						...(result.deliveryId !== undefined ? { deliveryId: result.deliveryId } : {}),
						...(result.eventIds !== undefined ? { eventIds: result.eventIds } : {}),
					},
					result.status,
				);
			}

			const channelWebhookMatch = /^\/ch\/([^/]+)$/u.exec(path);
			if (channelWebhookMatch?.[1]) {
				if (!hub.channelGateway) {
					return hubErrorResponse(hubError("unavailable", 503, "Channel gateway not configured"));
				}
				const handled = yield* handleChannelGatewayHttpRequest(
					hub.channelGateway,
					request,
					channelWebhookMatch[1],
				);
				if (handled.ok)
					yield* hub.signalHost(null, { t: "channels.offered", bindingId: channelWebhookMatch[1] });
				return handled;
			}

			const blobOpMatch = /^\/__hudson\/blobs\/([^/]+)$/u.exec(path);
			if (blobOpMatch?.[1] && request.method === "POST") {
				const isFollowUp = request.headers.get("x-hudson-blob-followup") === "1";
				yield* requireAuthenticatedRequest(request, { consumeProof: !isFollowUp });
				const blobId = blobOpMatch[1];
				const body = yield* parseJsonBody<{
					readonly action?: "create" | "get" | "upload" | "part" | "complete" | "deleted";
					readonly expectedBytes?: number;
					readonly expectedParts?: number;
					readonly lease?: string;
					readonly upload?: string;
					readonly index?: number;
					readonly etag?: string;
				}>(request);
				if (body.action === "create") {
					const grant = yield* hub.blobs.createGrant({
						accountId: hub.accountId,
						expectedBytes: body.expectedBytes ?? 0,
						expectedParts: body.expectedParts ?? 1,
					});
					return jsonNoStore(grant, 201);
				}
				if (body.action === "get") {
					const grant = yield* hub.blobs.getGrant(blobId);
					if (!grant || grant.deleted) {
						return hubErrorResponse(hubError("not_found", 404, "Blob grant not found"));
					}
					return jsonNoStore(grant, 200);
				}
				if (body.action === "upload" && body.lease && body.upload) {
					const grant = yield* hub.blobs.recordUploadStart({
						blobId,
						leaseId: body.lease,
						uploadId: body.upload,
					});
					return jsonNoStore(grant, 200);
				}
				if (body.action === "part" && body.lease && body.index !== undefined && body.etag) {
					const grant = yield* hub.blobs.recordPart({
						blobId,
						leaseId: body.lease,
						partNumber: body.index + 1,
						etag: body.etag,
					});
					return jsonNoStore(grant, 200);
				}
				if (body.action === "complete" && body.lease) {
					const grant = yield* hub.blobs.completeGrant({ blobId, leaseId: body.lease });
					return jsonNoStore(grant, 200);
				}
				if (body.action === "deleted" && body.lease) {
					const grant = yield* hub.blobs.markDeleted({ blobId, leaseId: body.lease });
					return jsonNoStore(grant, 200);
				}
				return hubErrorResponse(hubError("invalid_request", 400, "Unknown blob action"));
			}

			if (path === "/v1/pairings" && request.method === "POST") {
				const actor = yield* requireAuthenticatedRequest(request);
				if (actor.kind !== "principal") {
					return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
				}
				const body = yield* parseJsonBody<{ readonly kind?: "device" | "host" | "sandbox" }>(
					request,
				);
				const opened = yield* hub.pairings.open({
					kind: body.kind ?? "device",
					creatorPrincipal: actor.principalId,
					creatorJkt: actor.proof.thumbprint,
				});
				return jsonNoStore(opened, 201);
			}

			const pairingActionMatch =
				/^\/v1\/pairings\/([^/]+)(?:\/(commit|reveal|confirm|welcome|cancel))?$/u.exec(path);
			if (pairingActionMatch?.[1]) {
				const pairingId = pairingActionMatch[1];
				const action = pairingActionMatch[2];

				if (action === "commit" && request.method === "POST") {
					if (request.headers.has("x-hudson-principal")) {
						yield* requireAuthenticatedRequest(request);
					} else if (
						request.headers.has("x-hudson-proof") ||
						request.headers.has("x-hudson-dpop-jti")
					) {
						yield* requireDpopOnlyGuest(request);
					}
					const body = yield* parseJsonBody<{
						readonly commitment?: string;
						readonly mac?: string;
						readonly network?: string;
					}>(request);
					if (!body.commitment || !body.mac) {
						return hubErrorResponse(
							hubError("invalid_request", 400, "Missing pairing commitment or mac"),
						);
					}
					const committed = yield* hub.pairings.commit({
						pairingId,
						commitment: body.commitment,
						mac: body.mac,
						...(body.network !== undefined ? { network: body.network } : {}),
					});
					return jsonNoStore(committed, 200);
				}

				if (action === "reveal" && request.method === "POST") {
					if (request.headers.has("x-hudson-principal")) {
						yield* requireAuthenticatedRequest(request);
					} else if (
						request.headers.has("x-hudson-proof") ||
						request.headers.has("x-hudson-dpop-jti")
					) {
						yield* requireDpopOnlyGuest(request);
					}
					const body = yield* parseJsonBody<{
						readonly sigJwk?: P256PublicJwk;
						readonly sig?: P256PublicJwk;
						readonly kxJwk?: P256PublicJwk;
						readonly kx?: P256PublicJwk;
						readonly nx?: string;
						readonly platform?: PairingPlatformName;
						readonly principal?: string;
						readonly hostId?: string;
						readonly network?: string;
					}>(request);
					const sigJwk = body.sigJwk ?? body.sig;
					const kxJwk = body.kxJwk ?? body.kx;
					if (!sigJwk || !kxJwk || !body.nx || !body.platform) {
						return hubErrorResponse(
							hubError("invalid_request", 400, "Missing pairing reveal keys or platform"),
						);
					}
					const revealed = yield* hub.pairings.reveal({
						pairingId,
						sigJwk,
						kxJwk,
						nx: body.nx,
						platform: body.platform,
						...(body.principal !== undefined ? { principal: body.principal } : {}),
						...(body.hostId !== undefined ? { hostId: body.hostId } : {}),
						...(body.network !== undefined ? { network: body.network } : {}),
					});
					return jsonNoStore(revealed, 200);
				}

				if (action === "confirm" && request.method === "POST") {
					const actor = yield* requireAuthenticatedRequest(request);
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const body = yield* parseJsonBody<{
						readonly requestId?: string;
						readonly matched?: boolean;
					}>(request);
					const confirmed = yield* hub.pairings.confirm({
						pairingId,
						creatorPrincipal: actor.principalId,
						requestId: body.requestId ?? actor.proof.jti,
						matched: body.matched === true,
					});
					return jsonNoStore(confirmed, 200);
				}

				if (action === "welcome" && request.method === "POST") {
					const actor = yield* requireAuthenticatedRequest(request);
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const body = yield* parseJsonBody<{
						readonly admittedSeq?: number;
						readonly expectedSigJwk?: P256PublicJwk;
						readonly sig?: P256PublicJwk;
						readonly expectedKxJwk?: P256PublicJwk;
						readonly kx?: P256PublicJwk;
						readonly expectedPlatform?: PairingPlatformName;
						readonly platform?: PairingPlatformName;
						readonly sealedWelcome?: string;
						readonly sealed?: string;
						readonly delegatedResult?: Readonly<Record<string, unknown>>;
					}>(request);
					const expectedSigJwk = body.expectedSigJwk ?? body.sig;
					const expectedKxJwk = body.expectedKxJwk ?? body.kx;
					const expectedPlatform = body.expectedPlatform ?? body.platform;
					const sealedWelcome = body.sealedWelcome ?? body.sealed;
					if (
						typeof body.admittedSeq !== "number" ||
						!expectedSigJwk ||
						!expectedKxJwk ||
						!expectedPlatform ||
						!sealedWelcome
					) {
						return hubErrorResponse(
							hubError("invalid_request", 400, "Missing pairing welcome fields"),
						);
					}
					const welcomed = yield* hub.pairings.welcome({
						pairingId,
						creatorPrincipal: actor.principalId,
						admittedSeq: body.admittedSeq,
						expectedSigJwk,
						expectedKxJwk,
						expectedPlatform,
						sealedWelcome,
						...(body.delegatedResult !== undefined
							? { delegatedResult: body.delegatedResult }
							: {}),
					});
					return jsonNoStore(welcomed, 200);
				}

				if (
					(action === "cancel" && request.method === "POST") ||
					(action === undefined && request.method === "DELETE")
				) {
					const actor = yield* requireAuthenticatedRequest(request);
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const cancelled = yield* hub.pairings.cancel({
						pairingId,
						creatorPrincipal: actor.principalId,
					});
					return jsonNoStore(cancelled, 200);
				}

				if (action === undefined && request.method === "GET") {
					const receiptToken = request.headers.get("pairing-receipt");
					if (!request.headers.has("x-hudson-principal") && receiptToken) {
						if (request.headers.has("x-hudson-proof") || request.headers.has("x-hudson-dpop-jti")) {
							yield* requireDpopOnlyGuest(request);
						}
						const view = yield* hub.pairings.getWithReceipt({ pairingId, receiptToken });
						return jsonNoStore(view, 200);
					}
					const actor = yield* requireAuthenticatedRequest(request);
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const view = yield* hub.pairings.getForCreator({
						pairingId,
						creatorPrincipal: actor.principalId,
					});
					return jsonNoStore(view, 200);
				}
			}

			if (path === "/v1/device-codes/enable" && request.method === "POST") {
				yield* assertAdmin(yield* requireAuthenticatedRequest(request));
				const body = yield* parseJsonBody<{ readonly enabled?: boolean }>(request).pipe(
					Effect.orElseSucceed(() => ({ enabled: true as boolean | undefined })),
				);
				const res = yield* hub.deviceCodes.setEnabled(body.enabled !== false);
				return jsonNoStore(res, 200);
			}

			if (path === "/v1/device-codes/disable" && request.method === "POST") {
				yield* assertAdmin(yield* requireAuthenticatedRequest(request));
				const res = yield* hub.deviceCodes.setEnabled(false);
				return jsonNoStore(res, 200);
			}

			if (path === "/v1/device-codes" && request.method === "POST") {
				const guest = yield* requireDpopOnlyGuest(request);
				const body = yield* parseJsonBody<{
					readonly sig?: P256PublicJwk;
					readonly kx?: P256PublicJwk;
					readonly nx?: string;
					readonly admission?: Readonly<Record<string, unknown>>;
				}>(request);
				if (!body.sig || !body.kx || !body.nx) {
					return hubErrorResponse(hubError("invalid_request", 400, "Missing candidate keys"));
				}
				if (jwkThumbprint(body.sig) !== guest.proof.thumbprint) {
					return hubErrorResponse(
						hubError("forbidden", 403, "DPoP proof key must match candidate signing key"),
					);
				}
				const observedAddress = request.headers.get("cf-connecting-ip") ?? undefined;
				const created = yield* hub.deviceCodes.createAttempt({
					candidateSigJwk: body.sig,
					candidateKxJwk: body.kx,
					candidateNx: body.nx,
					admissionDraft: body.admission ?? {},
					...(observedAddress !== undefined ? { observedAddress } : {}),
				});
				return jsonNoStore(created, 201);
			}

			const deviceCodeActionMatch =
				/^\/v1\/device-codes\/([^/]+)(?:\/(inspect|confirm|approve))?$/u.exec(path);
			if (deviceCodeActionMatch?.[1]) {
				const attemptId = deviceCodeActionMatch[1];
				const action = deviceCodeActionMatch[2];

				if (action === undefined && request.method === "GET") {
					const guest = yield* requireDpopOnlyGuest(request);
					const outcome = yield* hub.deviceCodes.poll({
						attemptId,
						candidateJkt: guest.proof.thumbprint,
					});
					return jsonNoStore(outcome, outcome.status);
				}

				if (action === "inspect" && request.method === "GET") {
					yield* assertAdmin(yield* requireAuthenticatedRequest(request));
					const inspected = yield* hub.deviceCodes.inspect(attemptId);
					return jsonNoStore(inspected, 200);
				}

				if (action === "confirm" && request.method === "POST") {
					const admin = yield* assertAdmin(yield* requireAuthenticatedRequest(request));
					const body = yield* parseJsonBody<{ readonly code?: string; readonly userCode?: string }>(
						request,
					);
					const suppliedCode = body.code ?? body.userCode;
					if (!suppliedCode) {
						return hubErrorResponse(hubError("invalid_request", 400, "Missing device user code"));
					}
					const confirmed = yield* hub.deviceCodes.inspectAndConfirm({
						attemptId,
						suppliedCode,
						adminPrincipal: admin.principalId,
						adminJkt: admin.proof.thumbprint,
					});
					return jsonNoStore(confirmed, 200);
				}

				if (action === "approve" && request.method === "POST") {
					const admin = yield* assertAdmin(yield* requireAuthenticatedRequest(request));
					const body = yield* parseJsonBody<{
						readonly entry?: SignedMembershipEntry;
						readonly signedAdmissionEntry?: SignedMembershipEntry;
					}>(request);
					const signedAdmissionEntry = body.entry ?? body.signedAdmissionEntry;
					if (!signedAdmissionEntry)
						return hubErrorResponse(
							hubError("invalid_request", 400, "Missing signed admission entry"),
						);
					const approved = yield* hub.deviceCodes.approveAndAppend({
						accountId: hub.accountId,
						attemptId,
						adminPrincipal: admin.principalId,
						adminJkt: admin.proof.thumbprint,
						signedAdmissionEntry,
					});
					yield* hub.signalHost(null, { t: "log.head", seq: approved.seq, hash: approved.hash });
					return jsonNoStore(approved, 200);
				}
			}

			const accountMatch = /^\/v1\/accounts\/([^/]+)\/(.+)$/u.exec(path);
			if (accountMatch?.[1] && accountMatch[2]) {
				const acct = accountMatch[1];
				const subRoute = accountMatch[2];

				if (subRoute === "log") {
					if (request.method === "GET") {
						yield* requireAuthenticatedRequest(request, {
							expectedAccountId: acct,
							allowRecovery: true,
						});
						const since = Number(url.searchParams.get("since") ?? "0");
						const entries = yield* hub.membership.listEntries(
							acct,
							Number.isSafeInteger(since) && since >= 0 ? since : 0,
						);
						const head = yield* hub.membership.getHead(acct);
						return jsonNoStore({ account: acct, head, entries }, 200);
					}
					if (request.method === "POST") {
						const actor = yield* requireAuthenticatedRequest(request, {
							expectedAccountId: acct,
							allowRecovery: true,
						});
						const body = yield* parseJsonBody<{
							readonly entries?: readonly SignedMembershipEntry[];
						}>(request);
						if (
							actor.kind === "recovery" &&
							((body.entries ?? []).length === 0 ||
								(body.entries ?? []).some((entry) => entry.signer.type !== "recovery"))
						) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Recovery credentials may append only recovery entries"),
							);
						}
						const res = yield* hub.membership.appendEntries({
							accountId: acct,
							entries: body.entries ?? [],
						});
						yield* hub.signalHost(null, { t: "log.head", seq: res.head.seq, hash: res.head.hash });
						return jsonNoStore({ head: res.head, revoked: res.revokedPrincipals }, 200);
					}
				}

				if (subRoute === "recovery-wrap" && request.method === "GET") {
					yield* requireAuthenticatedRequest(request, {
						expectedAccountId: acct,
						allowRecovery: true,
					});
					const wraps = yield* hub.recovery.listRecoveryKeyWraps();
					if (wraps.length === 0) {
						return hubErrorResponse(hubError("not_found", 404, "Recovery wrap not found"));
					}
					return jsonNoStore(
						{
							wraps: wraps.map((wrap) => ({
								wrapId: wrap.wrapId,
								epoch: wrap.epoch,
								recipientId: wrap.recipientId,
								recipientKind: wrap.recipientKind,
								wrapped: base64UrlEncode(wrap.wrappedBlob),
								aadDigest: wrap.aadDigest,
							})),
						},
						200,
					);
				}

				if (subRoute === "key-wraps" && request.method === "GET") {
					const actor = yield* requireAuthenticatedRequest(request, {
						expectedAccountId: acct,
						allowRecovery: false,
					});
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const wraps = yield* hub.recovery.listKeyWrapsForRecipient(actor.principalId);
					return jsonNoStore(
						{
							wraps: wraps.map((wrap) => ({
								wrapId: wrap.wrapId,
								epoch: wrap.epoch,
								recipientId: wrap.recipientId,
								recipientKind: wrap.recipientKind,
								wrapped: base64UrlEncode(wrap.wrappedBlob),
								aadDigest: wrap.aadDigest,
							})),
						},
						200,
					);
				}

				const keyWrapMatch = /^(?:keys|key-wraps)\/(\d+)\/([^/]+)$/u.exec(subRoute);
				if (keyWrapMatch?.[1] && keyWrapMatch[2]) {
					const epoch = Number(keyWrapMatch[1]);
					const recipientId = keyWrapMatch[2];
					if (request.method === "PUT") {
						yield* assertAdmin(
							yield* requireAuthenticatedRequest(request, {
								expectedAccountId: acct,
								allowRecovery: false,
							}),
						);
						const body = yield* parseJsonBody<{
							readonly wrapped?: string;
							readonly kind?: "principal" | "recovery";
						}>(request);
						if (!body.wrapped) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Missing wrapped key bytes"),
							);
						}
						const wrappedBytes = yield* Effect.try({
							try: () => base64UrlDecode(body.wrapped as string),
							catch: () => hubError("invalid_request", 400, "Invalid base64url key wrap"),
						});
						const saved = yield* hub.recovery.putKeyWrap({
							epoch,
							recipientId,
							recipientKind: body.kind ?? "principal",
							wrappedBlob: wrappedBytes,
						});
						return jsonNoStore(
							{
								wrapId: saved.wrapId,
								epoch: saved.epoch,
								recipientId: saved.recipientId,
								recipientKind: saved.recipientKind,
								aadDigest: saved.aadDigest,
							},
							200,
						);
					}
					if (request.method === "GET") {
						const actor = yield* requireAuthenticatedRequest(request, {
							expectedAccountId: acct,
							allowRecovery: true,
						});
						const wrap = yield* hub.recovery.getKeyWrap({ epoch, recipientId });
						if (actor.kind === "recovery") {
							// invariant(AD-16): bare recovery credentials may ONLY read designated recovery wraps, never principal wraps
							if (wrap?.recipientKind !== "recovery") {
								return hubErrorResponse(
									hubError(
										"forbidden",
										403,
										"Recovery credentials cannot read principal key wraps",
									),
								);
							}
						}
						if (!wrap) {
							return hubErrorResponse(hubError("not_found", 404, "Key wrap not found"));
						}
						return jsonNoStore(
							{
								wrapId: wrap.wrapId,
								epoch: wrap.epoch,
								recipientId: wrap.recipientId,
								recipientKind: wrap.recipientKind,
								wrapped: base64UrlEncode(wrap.wrappedBlob),
								aadDigest: wrap.aadDigest,
							},
							200,
						);
					}
				}

				if (subRoute === "directory" && request.method === "GET") {
					yield* requireAuthenticatedRequest(request, { expectedAccountId: acct });
					const sinceParam = url.searchParams.get("since");
					const since = sinceParam !== null ? Number(sinceParam) : undefined;
					const result = yield* hub.directory.subscribe(
						since !== undefined && Number.isSafeInteger(since) && since >= 0 ? { since } : {},
					);
					return jsonNoStore(result, 200);
				}

				if (subRoute === "placements") {
					const actor = yield* requireAuthenticatedRequest(request, { expectedAccountId: acct });
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					if (request.method === "GET") {
						const hostId = url.searchParams.get("host");
						const threadId = url.searchParams.get("thread");
						if (threadId) {
							const rec = yield* hub.placement.getPlacement(threadId);
							if (!rec) return hubErrorResponse(hubError("not_found", 404, "Placement not found"));
							return jsonNoStore(rec, 200);
						}
						if (hostId) {
							const list = yield* hub.placement.listPlacementsForHost(hostId);
							return jsonNoStore({ placements: list }, 200);
						}
						return hubErrorResponse(
							hubError("invalid_request", 400, "Missing host or thread query parameter"),
						);
					}
					if (request.method === "POST") {
						const body = yield* parseJsonBody<{
							readonly threadId?: string;
							readonly hostId?: string;
							readonly epoch?: number;
							readonly targetKey?: string;
						}>(request);
						if (!body.threadId || !body.hostId) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Missing threadId or hostId"),
							);
						}
						const isAdminDevice =
							actor.authority.kind === "device" && actor.authority.role === "admin";
						// invariant(AD-21/P2-2): host principals may only seed placements for their own hostId and cannot hijack another host's existing placement; any non-increasing re-seed returns 409 conflict.
						if (actor.authority.kind === "host") {
							if (!actor.authority.hostId || actor.authority.hostId !== body.hostId) {
								return hubErrorResponse(
									hubError("forbidden", 403, "Host principal may only seed its own placements"),
								);
							}
						} else if (!isAdminDevice) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Placement seeding requires host or admin device"),
							);
						}
						const existing = yield* hub.placement.getPlacement(body.threadId);
						if (existing) {
							if (existing.hostId !== body.hostId && !isAdminDevice) {
								return hubErrorResponse(
									hubError("forbidden", 403, "Cannot hijack another host's thread placement"),
								);
							}
							const requestedEpoch = body.epoch ?? 1;
							if (requestedEpoch <= existing.epoch) {
								return hubErrorResponse(
									hubError("conflict", 409, "Placement epoch must exceed existing epoch"),
								);
							}
						}
						const seeded = yield* hub.placement.seedPlacement({
							threadId: body.threadId,
							hostId: body.hostId,
							...(body.epoch !== undefined ? { epoch: body.epoch } : {}),
							...(typeof body.targetKey === "string" && body.targetKey.trim().length > 0
								? { targetKey: normalizeMoveTargetKey(body.targetKey) }
								: {}),
						});
						return jsonNoStore(seeded, 201);
					}
				}

				if (subRoute === "blobs") {
					yield* requireAuthenticatedRequest(request, { expectedAccountId: acct });
					if (request.method === "POST") {
						const body = yield* parseJsonBody<{
							readonly expectedBytes?: number;
							readonly expectedParts?: number;
							readonly ttlSeconds?: number;
						}>(request);
						const grant = yield* hub.blobs.createGrant({
							accountId: acct,
							expectedBytes: body.expectedBytes ?? 0,
							expectedParts: body.expectedParts ?? 1,
							...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds } : {}),
						});
						return jsonNoStore(grant, 201);
					}
					if (request.method === "GET") {
						const hostId = url.searchParams.get("host");
						if (!hostId) {
							return hubErrorResponse(hubError("invalid_request", 400, "Missing host parameter"));
						}
						const kept = yield* hub.blobs.listKeptBlobsForHost(hostId);
						return jsonNoStore({ kept }, 200);
					}
				}

				if (subRoute === "channels" || subRoute.startsWith("channels/")) {
					const isRollbackDelete =
						request.method === "DELETE" && request.headers.get("x-hudson-rollback") === "1";
					const actor = yield* requireAuthenticatedRequest(request, {
						expectedAccountId: acct,
						consumeProof: !isRollbackDelete,
					});
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const bindingDeleteMatch = /^channels\/bindings\/([^/]+)$/u.exec(subRoute);
					if (bindingDeleteMatch?.[1] && request.method === "DELETE") {
						if (actor.authority.kind !== "device" || actor.authority.role !== "admin") {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Channel management requires an active admin owner device",
								),
							);
						}
						const bindingId = bindingDeleteMatch[1];
						const existed = yield* hub.channelBindings.deleteBinding(bindingId);
						if (hub.channelGateway) {
							yield* hub.channelGateway
								.unbindBindingAsOwner({ actor: actor.authority, bindingId })
								.pipe(Effect.ignore);
						}
						if (!existed) {
							return hubErrorResponse(hubError("not_found", 404, "Channel binding not found"));
						}
						return jsonNoStore({ unbound: true, bindingId }, 200);
					}
					if (subRoute === "channels/bindings" && request.method === "GET") {
						const bindings = yield* hub.channelBindings.listBindings();
						return jsonNoStore({ bindings }, 200);
					}
					if (
						(subRoute === "channels/bindings" || subRoute === "channels") &&
						request.method === "POST"
					) {
						if (actor.authority.kind !== "device" || actor.authority.role !== "admin") {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Channel management requires an active admin owner device",
								),
							);
						}
						const body = yield* parseJsonBody<{
							readonly action?: "register" | "unbind";
							readonly bindingId?: string;
							readonly platform?: unknown;
							readonly runtime?: BindingRuntime;
							readonly generation?: number;
							readonly hostId?: string;
							readonly strangerPolicy?: StrangerPolicy;
							readonly credentials?: Readonly<Record<string, string>>;
							readonly linkAddress?: string | null;
						}>(request);
						if (body.action === "unbind") {
							if (!body.bindingId) {
								return hubErrorResponse(
									hubError("invalid_request", 400, "Missing bindingId to unbind"),
								);
							}
							const existed = yield* hub.channelBindings.deleteBinding(body.bindingId);
							if (hub.channelGateway) {
								yield* hub.channelGateway
									.unbindBindingAsOwner({ actor: actor.authority, bindingId: body.bindingId })
									.pipe(Effect.ignore);
							}
							if (!existed) {
								return hubErrorResponse(hubError("not_found", 404, "Channel binding not found"));
							}
							return jsonNoStore({ unbound: true, bindingId: body.bindingId }, 200);
						}
						if (!isChannelPlatform(body.platform)) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Invalid or missing channel platform"),
							);
						}
						const bindingId =
							typeof body.bindingId === "string" && body.bindingId.trim().length > 0
								? body.bindingId.trim()
								: `bnd_${base64UrlEncode(randomBytes(16))}`;
						const runtime: BindingRuntime =
							body.runtime === "listener" || body.runtime === "local" ? body.runtime : "gateway";
						const generation =
							typeof body.generation === "number" &&
							Number.isSafeInteger(body.generation) &&
							body.generation >= 1
								? body.generation
								: 1;
						const strangerPolicy: StrangerPolicy =
							body.strangerPolicy === "ignore" ? "ignore" : "pairing";
						const credentials = body.credentials ?? {};
						const jurisdictionHeader = request.headers.get("x-hudson-account-jurisdiction");
						const jurisdiction: "default" | "eu" = jurisdictionHeader === "eu" ? "eu" : "default";
						let resolvedHostId = body.hostId;
						if (!resolvedHostId) {
							const fallbackHost = yield* hub.channelBindings.resolveHostForTarget({
								kind: "chief",
							});
							if (fallbackHost) resolvedHostId = fallbackHost;
						}
						let inboundPublicKey: string | undefined;
						let inboundEpoch = 1;
						if (resolvedHostId) {
							const enrollment = yield* hub.auth.getNoiseEnrollment(acct, resolvedHostId);
							if (enrollment) {
								inboundPublicKey = base64UrlEncode(p256JwkToPublicKey(enrollment.kxJwk));
								inboundEpoch = enrollment.epoch;
							}
						}
						if (!inboundPublicKey) {
							const persistedKey = yield* hub.channelBindings.loadOrCreateInboundKey();
							inboundPublicKey = persistedKey.publicKeyBase64Url;
							inboundEpoch = persistedKey.epoch;
						}
						const saved = yield* hub.channelBindings.saveBinding({
							binding: {
								bindingId,
								accountId: acct,
								jurisdiction,
								platform: body.platform,
								runtime,
								generation,
								...(resolvedHostId !== undefined ? { hostId: resolvedHostId } : {}),
								strangerPolicy,
								...(body.linkAddress !== undefined ? { linkAddress: body.linkAddress } : {}),
								inboundPublicKey,
								inboundEpoch,
							},
							credentials,
						});
						if (hub.channelGateway) {
							yield* hub.channelGateway.registerBindingAsOwner({
								actor: actor.authority,
								input: {
									bindingId: saved.bindingId,
									platform: saved.platform,
									runtime: saved.runtime,
									generation: saved.generation,
									strangerPolicy: saved.strangerPolicy,
									credentials,
									...(saved.linkAddress !== undefined ? { linkAddress: saved.linkAddress } : {}),
								},
								acquireAdapter: acquireProductionChannelAdapter,
							});
							if (saved.hostId) {
								const currentMove = yield* hub.channelGateway.inner.storage
									.read((state) => Effect.succeed(state.moves.get("account")))
									.pipe(Effect.orElseSucceed(() => undefined));
								const targetEpoch = saved.homeEpoch ?? 1;
								if (
									!currentMove ||
									currentMove.epoch < 1 ||
									(currentMove.state === "settled" && targetEpoch > currentMove.epoch)
								) {
									yield* hub.channelGateway.inner.delivery
										.setHomeMoveState({
											targetKey: "account",
											hostId: saved.hostId,
											epoch: Math.max(1, targetEpoch),
											state: "settled",
										})
										.pipe(Effect.ignore);
								}
							}
						}
						return jsonNoStore(saved, 201);
					}
					const persistedNotices = yield* hub.channelBindings.listPersistedNotices();
					const liveNotices = hub.channelGateway ? hub.channelGateway.listNotices() : [];
					const seenIds = new Set<string>();
					const notices = [...persistedNotices, ...liveNotices].filter((n) => {
						if (seenIds.has(n.noticeId)) return false;
						seenIds.add(n.noticeId);
						return true;
					});
					const bindings = yield* hub.channelBindings.listBindings();
					return jsonNoStore({ bindings, notices }, 200);
				}

				if (subRoute === "push" || subRoute.startsWith("push/")) {
					const actor = yield* requireAuthenticatedRequest(request, { expectedAccountId: acct });
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					if (subRoute === "push/vapid" && request.method === "GET") {
						if (hub.vapidPublicKey === undefined)
							return hubErrorResponse(
								hubError("unavailable", 503, "WebPush is not configured for this deployment"),
							);
						return jsonNoStore({ publicKey: hub.vapidPublicKey }, 200);
					}
					if (subRoute === "push/preferences" && request.method === "GET")
						return jsonNoStore(yield* hub.push.preferences(), 200);
					if (subRoute === "push/preferences" && request.method === "PUT") {
						if (actor.authority.kind !== "device" || actor.authority.role !== "admin")
							return hubErrorResponse(
								hubError("forbidden", 403, "Only the account owner sets push preferences"),
							);
						const body = yield* parseJsonBody<unknown>(request);
						const parsed = Schema.decodeUnknownOption(PushPreferencesBody)(body);
						if (Option.isNone(parsed))
							return hubErrorResponse(
								hubError("invalid_request", 400, "Push preferences are malformed"),
							);
						return jsonNoStore(yield* hub.push.setPreferences(parsed.value), 200);
					}
					if (subRoute === "push/notify" && request.method === "POST") {
						const publishingHost =
							actor.authority.kind === "host" ? actor.authority.hostId : undefined;
						if (!publishingHost)
							return hubErrorResponse(hubError("forbidden", 403, "Host authority required"));
						const body = yield* parseJsonBody<{
							readonly header?: Readonly<Record<string, unknown>>;
							readonly sealed?: string;
						}>(request);
						if (body.header === undefined || typeof body.header !== "object" || !body.sealed)
							return hubErrorResponse(
								hubError("invalid_request", 400, "Push publish requires header and sealed"),
							);
						const sealed = yield* Effect.try({
							try: () => base64UrlDecode(body.sealed as string),
							catch: () => hubError("invalid_request", 400, "Push sealed bytes are not base64url"),
						});
						if (sealed.byteLength > hubLimits.maxPushBody)
							return hubErrorResponse(
								hubError(
									"payload_too_large",
									413,
									`Sealed push body exceeds ${hubLimits.maxPushBody} bytes`,
								),
							);
						const outcome = yield* hub.publishHostPush(publishingHost, body.header, sealed);
						return jsonNoStore(outcome, outcome.admitted ? 202 : 200);
					}
					if (subRoute.startsWith("push/notifications/")) {
						const [notificationId, action] = subRoute
							.slice("push/notifications/".length)
							.split("/")
							.map((part) => decodeURIComponent(part));
						if (!notificationId)
							return hubErrorResponse(hubError("not_found", 404, "Unknown notification"));
						if (action === undefined && request.method === "GET") {
							const status = yield* hub.push.notificationStatus(notificationId);
							if (!status)
								return hubErrorResponse(hubError("not_found", 404, "Unknown notification"));
							return jsonNoStore(status, 200);
						}
						if (action === "resolve" && request.method === "POST") {
							return jsonNoStore(yield* hub.push.resolveNotification(notificationId), 200);
						}
						return hubErrorResponse(hubError("not_found", 404, "Unknown push route"));
					}
					if (request.method === "GET") {
						const isAdminDevice =
							actor.authority.kind === "device" && actor.authority.role === "admin";
						const subscriptions = isAdminDevice
							? yield* hub.push.listActiveSubscriptions()
							: yield* hub.push.listActiveSubscriptionsForPrincipal(actor.principalId);
						return jsonNoStore({ subscriptions }, 200);
					}
					if (request.method === "POST" || request.method === "PUT") {
						const body = yield* parseJsonBody<unknown>(request);
						if (body === null || typeof body !== "object" || Array.isArray(body)) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Invalid push subscription payload"),
							);
						}
						const raw = body as {
							readonly subId?: unknown;
							readonly transport?: unknown;
							readonly endpoint?: unknown;
							readonly keys?: unknown;
						};
						if (
							typeof raw.subId !== "string" ||
							raw.subId.length === 0 ||
							raw.subId.length > 256 ||
							!isValidPushTransport(raw.transport) ||
							typeof raw.endpoint !== "string" ||
							raw.endpoint.length === 0 ||
							raw.endpoint.length > 2048 ||
							(raw.keys !== undefined && !isValidPushKeys(raw.keys))
						) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Invalid push subscription fields"),
							);
						}
						const saved = yield* hub.push.upsertSubscription({
							subId: raw.subId,
							principalId: actor.principalId,
							transport: raw.transport,
							endpoint: raw.endpoint,
							keys: raw.keys ?? {},
						});
						return jsonNoStore(saved, 200);
					}
					if (request.method === "DELETE") {
						const disabled = yield* hub.push.disableSubscriptionsForPrincipal(
							actor.principalId,
							"user_disabled",
						);
						return jsonNoStore({ disabled }, 200);
					}
				}

				if (subRoute === "events" || subRoute.startsWith("events/")) {
					const isRollbackDelete =
						request.method === "DELETE" && request.headers.get("x-hudson-rollback") === "1";
					const actor = yield* requireAuthenticatedRequest(request, {
						expectedAccountId: acct,
						consumeProof: !isRollbackDelete,
					});
					if (actor.kind !== "principal") {
						return hubErrorResponse(hubError("forbidden", 403, "Principal authority required"));
					}
					const canManageHostEvents =
						actor.authority.kind !== "sandbox" &&
						actor.authority.kind !== "container" &&
						(actor.authority.kind === "host" ||
							(actor.authority.kind === "device" && actor.authority.role === "admin"));
					const canAccessHostEvents = (targetHostId: string): boolean =>
						canManageHostEvents &&
						((actor.authority.kind === "host" && actor.authority.hostId === targetHostId) ||
							(actor.authority.kind === "device" && actor.authority.role === "admin"));

					if (subRoute === "events/offers" && request.method === "GET") {
						const hostId =
							url.searchParams.get("host") ??
							(actor.authority.kind === "host" ? actor.authority.hostId : undefined);
						if (!hostId) {
							return hubErrorResponse(hubError("invalid_request", 400, "Missing host parameter"));
						}
						if (!canAccessHostEvents(hostId)) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Host event offers require matching host or admin device",
								),
							);
						}
						const rawLimit = url.searchParams.get("limit");
						let limit = 64;
						if (rawLimit !== null) {
							const parsedLimit = Number(rawLimit);
							if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
								return hubErrorResponse(
									hubError("invalid_request", 400, "Invalid limit parameter"),
								);
							}
							limit = Math.min(parsedLimit, hubLimits.maxEventCount);
						}
						const offers = yield* hub.eventQueue.offerForHost({
							hostId,
							connId: "http",
							maxCount: limit,
						});
						return jsonNoStore(
							{
								hostId,
								offers: offers.map((o) => ({
									eventId: o.eventId,
									hookId: o.hookId,
									sourceId: o.sourceId,
									targetId: o.targetId,
									hostId: o.hostId,
									...(o.threadId !== undefined ? { threadId: o.threadId } : {}),
									...(o.placementEpoch !== undefined ? { placementEpoch: o.placementEpoch } : {}),
									groupId: o.groupId,
									urgency: o.urgency,
									payloadKind: o.payloadKind,
									...(o.verifiedDigest ? { verifiedDigest: o.verifiedDigest } : {}),
									...(o.payloadBlob !== undefined
										? { payloadBase64Url: base64UrlEncode(o.payloadBlob) }
										: {}),
									...(o.r2Key !== undefined ? { r2Key: o.r2Key } : {}),
									byteLength: o.byteLength,
									sha256: o.sha256,
								})),
							},
							200,
						);
					}

					if (subRoute === "events/offers/ack" && request.method === "POST") {
						const body = yield* parseJsonBody<{
							readonly hostId?: string;
							readonly eventIds?: readonly unknown[];
						}>(request, "event offer ack JSON");
						if (
							typeof body.hostId !== "string" ||
							body.hostId.length === 0 ||
							!Array.isArray(body.eventIds) ||
							!body.eventIds.every((id) => typeof id === "string" && id.length > 0)
						) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Missing hostId or valid eventIds array"),
							);
						}
						if (!canAccessHostEvents(body.hostId)) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Event ACK requires matching host or admin device"),
							);
						}
						const eventIds = body.eventIds as readonly string[];
						const ackedCount = yield* hub.eventQueue.ackEvents({
							hostId: body.hostId,
							eventIds,
						});
						return jsonNoStore({ hostId: body.hostId, ackedCount, eventIds }, 200);
					}

					if (subRoute === "events/offers/nack" && request.method === "POST") {
						const body = yield* parseJsonBody<{
							readonly hostId?: string;
							readonly items?: readonly unknown[];
						}>(request, "event offer nack JSON");
						if (
							typeof body.hostId !== "string" ||
							body.hostId.length === 0 ||
							!Array.isArray(body.items)
						) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Missing hostId or valid items array"),
							);
						}
						const parsedItems: {
							readonly eventId: string;
							readonly retryAfterMs?: number;
							readonly permanent?: boolean;
						}[] = [];
						for (const raw of body.items) {
							if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
								return hubErrorResponse(
									hubError("invalid_request", 400, "Malformed event offer nack item"),
								);
							}
							const rec = raw as {
								readonly eventId?: unknown;
								readonly retryAfterMs?: unknown;
								readonly permanent?: unknown;
							};
							if (typeof rec.eventId !== "string" || rec.eventId.length === 0) {
								return hubErrorResponse(
									hubError("invalid_request", 400, "Each nack item requires a non-empty eventId"),
								);
							}
							if (
								rec.retryAfterMs !== undefined &&
								(typeof rec.retryAfterMs !== "number" ||
									!Number.isFinite(rec.retryAfterMs) ||
									rec.retryAfterMs < 0)
							) {
								return hubErrorResponse(
									hubError("invalid_request", 400, "Invalid retryAfterMs value"),
								);
							}
							if (rec.permanent !== undefined && typeof rec.permanent !== "boolean") {
								return hubErrorResponse(hubError("invalid_request", 400, "Invalid permanent flag"));
							}
							parsedItems.push({
								eventId: rec.eventId,
								...(typeof rec.retryAfterMs === "number" ? { retryAfterMs: rec.retryAfterMs } : {}),
								...(typeof rec.permanent === "boolean" ? { permanent: rec.permanent } : {}),
							});
						}
						if (!canAccessHostEvents(body.hostId)) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Event NACK requires matching host or admin device"),
							);
						}
						const outcome = yield* hub.eventQueue.nackEvents({
							hostId: body.hostId,
							items: parsedItems,
						});
						yield* hub.alarm.syncPlatformAlarm().pipe(Effect.ignore);
						return jsonNoStore({ hostId: body.hostId, ...outcome }, 200);
					}

					const offerPayloadMatch = /^events\/offers\/([^/]+)\/payload$/u.exec(subRoute);
					if (offerPayloadMatch?.[1] && request.method === "GET") {
						const eventId = offerPayloadMatch[1];
						const hostId =
							url.searchParams.get("host") ??
							(actor.authority.kind === "host" ? actor.authority.hostId : undefined);
						if (!hostId) {
							return hubErrorResponse(hubError("invalid_request", 400, "Missing host parameter"));
						}
						if (!canAccessHostEvents(hostId)) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Event payload retrieval requires matching host or admin device",
								),
							);
						}
						const offer = yield* hub.eventQueue.getOfferForHost({ hostId, eventId });
						if (!offer) {
							return hubErrorResponse(hubError("not_found", 404, "Event offer not found"));
						}
						if (offer.r2Key !== undefined) {
							const r2 = hub.r2;
							if (!r2) {
								return hubErrorResponse(
									hubError("unavailable", 503, "Event payload storage unavailable"),
								);
							}
							const r2Key = offer.r2Key;
							const obj = yield* Effect.tryPromise({
								try: () => r2.get(r2Key),
								catch: () =>
									hubError("storage_error", 503, "Failed reading offloaded event payload"),
							});
							if (!obj) {
								return hubErrorResponse(
									hubError("not_found", 404, "Offloaded event payload not found"),
								);
							}
							return new Response(obj.body, {
								status: 200,
								headers: {
									"cache-control": "private, no-store",
									"content-type": "application/octet-stream",
									"content-length": String(obj.size),
									"x-hudson-event-id": offer.eventId,
									"x-hudson-payload-kind": offer.payloadKind,
									"x-hudson-sha256": offer.sha256,
								},
							});
						}
						if (offer.payloadBlob !== undefined) {
							return new Response(offer.payloadBlob, {
								status: 200,
								headers: {
									"cache-control": "private, no-store",
									"content-type": "application/octet-stream",
									"content-length": String(offer.payloadBlob.byteLength),
									"x-hudson-event-id": offer.eventId,
									"x-hudson-payload-kind": offer.payloadKind,
									"x-hudson-sha256": offer.sha256,
								},
							});
						}
						return hubErrorResponse(hubError("not_found", 404, "Event payload unavailable"));
					}

					const deleteHookMatch = /^events\/([^/]+)$/u.exec(subRoute);
					if (request.method === "DELETE" && (subRoute === "events" || deleteHookMatch !== null)) {
						if (!canManageHostEvents) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Event hook deletion requires matching host or admin device",
								),
							);
						}
						const hookId = deleteHookMatch?.[1] ?? url.searchParams.get("hookId");
						if (!hookId) {
							return hubErrorResponse(hubError("invalid_request", 400, "Missing hookId"));
						}
						const existing = yield* hub.eventIntake.getHook(hookId);
						if (!existing) {
							return hubErrorResponse(hubError("not_found", 404, "Event hook not found"));
						}
						if (!canAccessHostEvents(existing.hostId)) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Event hook deletion requires matching host or admin device",
								),
							);
						}
						if (!existing.active) {
							return hubErrorResponse(hubError("not_found", 404, "Event hook not found"));
						}
						const deleted = yield* hub.eventIntake.deleteHook(hookId);
						if (!deleted) {
							return hubErrorResponse(hubError("not_found", 404, "Event hook not found"));
						}
						return jsonNoStore({ deleted: true, ...deleted }, 200);
					}
					if (subRoute === "events" && request.method === "GET") {
						if (!canManageHostEvents) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Host events require matching host or admin device"),
							);
						}
						const hostId = url.searchParams.get("host");
						if (!hostId) {
							return hubErrorResponse(hubError("invalid_request", 400, "Missing host parameter"));
						}
						if (!canAccessHostEvents(hostId)) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Host events require matching host or admin device"),
							);
						}
						const held = yield* hub.eventQueue.countHeldForHost(hostId);
						return jsonNoStore({ hostId, held }, 200);
					}
					if (subRoute === "events" && request.method === "POST") {
						if (!canManageHostEvents) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Event hook registration requires matching host or admin device",
								),
							);
						}
						const body = yield* parseJsonBody<{
							readonly hookId?: string;
							readonly sourceId?: string;
							readonly targetId?: string;
							readonly hostId?: string;
							readonly provider?: string;
							readonly sourceKind?:
								| "webhook"
								| "channel"
								| "mcp"
								| "otlp"
								| "poller"
								| "watch"
								| "email"
								| "timer"
								| "agent_report"
								| "control"
								| "check";
							readonly token?: string;
							readonly verificationMode?: "gateway" | "host";
							readonly config?: Readonly<Record<string, unknown>>;
							readonly maxBodyBytes?: number;
						}>(request);
						if (
							!body.hookId ||
							!body.sourceId ||
							!body.targetId ||
							!body.hostId ||
							!body.provider ||
							!body.token
						) {
							return hubErrorResponse(
								hubError("invalid_request", 400, "Missing event hook fields"),
							);
						}
						if (!canAccessHostEvents(body.hostId)) {
							return hubErrorResponse(
								hubError(
									"forbidden",
									403,
									"Event hook registration requires matching host or admin device",
								),
							);
						}
						const existing = yield* hub.eventIntake.getHook(body.hookId);
						if (existing && !canAccessHostEvents(existing.hostId)) {
							return hubErrorResponse(
								hubError("forbidden", 403, "Event hook belongs to another host"),
							);
						}
						const registered = yield* hub.eventIntake.registerHook({
							hookId: body.hookId,
							sourceId: body.sourceId,
							targetId: body.targetId,
							hostId: body.hostId,
							provider: body.provider,
							token: body.token,
							...(request.headers.get("x-hudson-hook-token-valid") === "0"
								? { tokenVerified: false }
								: {}),
							...(body.sourceKind !== undefined ? { sourceKind: body.sourceKind } : {}),
							...(body.verificationMode !== undefined
								? { verificationMode: body.verificationMode }
								: {}),
							...(body.config !== undefined ? { config: body.config } : {}),
							...(body.maxBodyBytes !== undefined ? { maxBodyBytes: body.maxBodyBytes } : {}),
						});
						return jsonNoStore(registered, 201);
					}
				}

				if (subRoute === "archive" && request.method === "POST") {
					yield* assertAdmin(
						yield* requireAuthenticatedRequest(request, { expectedAccountId: acct }),
					);
					yield* hub.membership.archiveAccount(acct);
					return jsonNoStore({ archived: true, account: acct }, 200);
				}

				if (subRoute === "erasure") {
					yield* assertAdmin(
						yield* requireAuthenticatedRequest(request, { expectedAccountId: acct }),
					);
					if (request.method === "GET") {
						const state = yield* hub.membership.getErasureState(acct);
						if (!state) {
							return hubErrorResponse(hubError("not_found", 404, "No erasure request found"));
						}
						return jsonNoStore(state, 200);
					}
					if (request.method === "POST") {
						const body = yield* parseJsonBody<{ readonly graceSeconds?: number }>(request).pipe(
							Effect.orElseSucceed(() => ({ graceSeconds: undefined })),
						);
						const receipt = yield* hub.membership.requestAccountErasure({
							accountId: acct,
							...(body.graceSeconds !== undefined ? { graceSeconds: body.graceSeconds } : {}),
						});
						return jsonNoStore(receipt, 202);
					}
				}

				if (subRoute.startsWith("keepers/")) {
					yield* requireAuthenticatedRequest(request, { expectedAccountId: acct });
					return yield* handleKeeperHttpRequest(hub.keeper, request);
				}
			}

			return hubErrorResponse(hubError("not_found", 404, `Unknown hub route: ${path}`));
		}).pipe(Effect.catch((error) => Effect.succeed(hubErrorResponse(error))));
	}
}
