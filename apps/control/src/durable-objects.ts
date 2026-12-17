import {
	AccountHub,
	acceptHubChannelBriefing,
	acceptHubChannelOutput,
	acquireProductionChannelAdapter,
	type ChannelBindingStoreApi,
	type DurableObjectPort,
	type DurableSqlBinding,
	type DurableSqlCursor,
	type DurableStoragePort,
	type HubChannelAdapterService,
	type HubChannelBindingRecord,
	type HubChannelBindingRuntime,
	type HubChannelCarrierFailure,
	type HubChannelGatewayServiceApi,
	type HubChannelStrangerPolicy,
	handleChannelGatewayHttpRequest,
	handleIngestShardHttpRequest,
	handleKeeperHttpRequest,
	initializeHubSchema,
	isChannelPlatform,
	isHubChannelBriefing,
	lookupMoveState,
	makeAuthService,
	makeChannelBindingStore,
	makeEventIntakeService,
	makeHubChannelGateway,
	makeInboundEmailRoutesService,
	makeIngestShardService,
	makeSandboxKeeperService,
	makeSealedRegistry,
	normalizeMoveTargetKey,
	publishHomeDecision,
	type R2BucketPort,
	type WebSocketAutoResponsePair,
	type WebSocketPairFactory,
	type WebSocketPort,
} from "@hudson/hub";
import { base64UrlDecode, sha256 } from "@hudson/protocol/crypto";
import { RoutedDecision } from "@hudson/protocol/decisions-executive";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { DurableObjectNamespacePort } from "./authorization.ts";
import { signDecisionHandoff } from "./decision-handoff.ts";
import { nonEmptySecret, pushProvidersFromEnv } from "./push-env.ts";

const TEXT_ENCODER = new TextEncoder();

interface CloudflareSqlStoragePort {
	readonly exec: <Row extends Record<string, unknown> = Record<string, unknown>>(
		statement: string,
		...bindings: readonly DurableSqlBinding[]
	) => DurableSqlCursor<Row>;
}

interface CloudflareDurableObjectStoragePort {
	readonly sql: CloudflareSqlStoragePort;
	readonly transactionSync: <T>(fn: () => T) => T;
	readonly get: <T = unknown>(key: string) => Promise<T | undefined>;
	readonly put: <T = unknown>(key: string, value: T) => Promise<void>;
	readonly delete: (key: string) => Promise<boolean>;
	readonly list: <T = unknown>(options?: {
		readonly prefix?: string;
		readonly limit?: number;
	}) => Promise<Map<string, T>>;
	readonly getAlarm: () => Promise<number | null>;
	readonly setAlarm: (scheduledTime: number) => Promise<void>;
	readonly deleteAlarm: () => Promise<void>;
}

interface CloudflareDurableObjectId {
	readonly name?: string;
	readonly toString: () => string;
}

export interface CloudflareDurableObjectState {
	readonly id: CloudflareDurableObjectId;
	readonly storage: CloudflareDurableObjectStoragePort;
	readonly acceptWebSocket: (ws: WebSocketPort, tags?: readonly string[]) => void;
	readonly getWebSockets: (tag?: string) => readonly WebSocketPort[];
	readonly setWebSocketAutoResponse: (pair?: WebSocketAutoResponsePair) => void;
	readonly getWebSocketAutoResponseTimestamp: (ws: WebSocketPort) => Date | null;
	readonly blockConcurrencyWhile: <T>(callback: () => Promise<T>) => Promise<T>;
}

interface DurableObjectEnvBindings {
	readonly HUB_MASTER_KEY?: string;
	readonly DEPLOYMENT_ORIGIN?: string;
	readonly DEPLOYMENT_SIGNING_KEY?: string;
	readonly TICKET_KEY?: string;
	readonly HOOK_URL_KEY?: string;
	readonly KEEPER_KEY?: string;
	readonly PLAN?: "free" | "paid";
	readonly PUSH_VAPID_PUBLIC_KEY?: string;
	readonly PUSH_VAPID_PRIVATE_KEY?: string;
	readonly PUSH_VAPID_SUBJECT?: string;
	readonly WEBPUSH_TEST_ORIGIN?: string;
	readonly APNS_TEAM_ID?: string;
	readonly APNS_KEY_ID?: string;
	readonly APNS_PRIVATE_KEY?: string;
	readonly APNS_TOPIC?: string;
	readonly APNS_ORIGIN?: string;
	readonly FCM_PROJECT_ID?: string;
	readonly FCM_CLIENT_EMAIL?: string;
	readonly FCM_PRIVATE_KEY?: string;
	readonly FCM_TOKEN_URI?: string;
	readonly FCM_ORIGIN?: string;
	readonly BLOBS?: R2BucketPort;
	readonly HUB?: DurableObjectNamespacePort;
	readonly GATEWAY?: DurableObjectNamespacePort;
	readonly WEB_SOCKET_PAIR_FACTORY?: WebSocketPairFactory;
	readonly CHANNEL_ADAPTER_FACTORY?: (
		binding: HubChannelBindingRecord,
	) => Effect.Effect<HubChannelAdapterService, HubChannelCarrierFailure, Scope.Scope>;
}

function misconfiguredResponse(message: string): Response {
	return Response.json(
		{ error: "misconfigured", message },
		{ status: 503, headers: { "cache-control": "no-store" } },
	);
}

function deriveHubMasterSecret(
	objectId: string,
	env: DurableObjectEnvBindings,
	domain: string,
): Uint8Array<ArrayBuffer> | undefined {
	// invariant(AD-16): DO master keys derive strictly from HUB_MASTER_KEY or DEPLOYMENT_SIGNING_KEY, never KEEPER_KEY or hard-coded defaults
	const material = nonEmptySecret(env.HUB_MASTER_KEY) ?? nonEmptySecret(env.DEPLOYMENT_SIGNING_KEY);
	if (!material) return undefined;
	return sha256(TEXT_ENCODER.encode(`${domain}:${objectId}:${material}`));
}

function deriveKeeperSecret(
	objectId: string,
	env: DurableObjectEnvBindings,
): Uint8Array<ArrayBuffer> | undefined {
	const material =
		nonEmptySecret(env.KEEPER_KEY) ??
		nonEmptySecret(env.HUB_MASTER_KEY) ??
		nonEmptySecret(env.DEPLOYMENT_SIGNING_KEY);
	if (!material) return undefined;
	return sha256(TEXT_ENCODER.encode(`hudson/sandbox-keeper:${objectId}:${material}`));
}

function adaptCloudflareDurableObjectState(state: CloudflareDurableObjectState): DurableObjectPort {
	const storage: DurableStoragePort = {
		sql: {
			exec: <Row extends Record<string, unknown> = Record<string, unknown>>(
				statement: string,
				...bindings: readonly DurableSqlBinding[]
			) => state.storage.sql.exec<Row>(statement, ...bindings),
		},
		transactionSync: (fn) => state.storage.transactionSync(fn),
		get: (key) => state.storage.get(key),
		put: (key, value) => state.storage.put(key, value),
		delete: (key) => state.storage.delete(key),
		list: (options) => state.storage.list(options),
		getAlarm: () => state.storage.getAlarm(),
		setAlarm: (scheduledTime) => state.storage.setAlarm(scheduledTime),
		deleteAlarm: () => state.storage.deleteAlarm(),
	};
	return {
		storage,
		acceptWebSocket: (ws, tags) => state.acceptWebSocket(ws, tags),
		getWebSockets: (tag) => state.getWebSockets(tag),
		setWebSocketAutoResponse: (pair) => state.setWebSocketAutoResponse(pair),
		getWebSocketAutoResponseTimestamp: (ws) => state.getWebSocketAutoResponseTimestamp(ws),
		blockConcurrencyWhile: (callback) => state.blockConcurrencyWhile(callback),
	};
}

export class AccountHubObject {
	readonly hub: AccountHub | undefined;
	private readonly misconfiguredMessage: string | undefined;

	constructor(state: CloudflareDurableObjectState, env: DurableObjectEnvBindings) {
		const accountId = state.id.name ?? state.id.toString();
		const masterSecret = deriveHubMasterSecret(accountId, env, "hudson/account-hub");
		if (!masterSecret) {
			this.misconfiguredMessage = "Missing HUB_MASTER_KEY or DEPLOYMENT_SIGNING_KEY";
			return;
		}
		const durableObject = adaptCloudflareDurableObjectState(state);
		initializeHubSchema(durableObject.storage.sql);
		const sealedRegistry = makeSealedRegistry(durableObject.storage, masterSecret);
		const bindingStore = makeChannelBindingStore(durableObject.storage, sealedRegistry, accountId);
		const ingressKey = sha256(
			TEXT_ENCODER.encode(
				`hudson/account-hub-channel-ingress:${accountId}:${nonEmptySecret(env.HUB_MASTER_KEY) ?? nonEmptySecret(env.DEPLOYMENT_SIGNING_KEY)}`,
			),
		);
		const mediaSigningSecret =
			nonEmptySecret(env.HOOK_URL_KEY) ??
			nonEmptySecret(env.HUB_MASTER_KEY) ??
			nonEmptySecret(env.DEPLOYMENT_SIGNING_KEY) ??
			"";
		const scope = Scope.makeUnsafe();
		const channelGateway = Effect.runSync(
			makeHubChannelGateway({
				accountId,
				ingressKey,
				mediaSigningSecret,
				inboundPublicKey: () =>
					bindingStore.loadOrCreateInboundKey().pipe(
						Effect.map((info) => ({ key: info.publicKey, epoch: info.epoch })),
						Effect.orDie,
					),
				hostFor: (target) =>
					bindingStore.resolveHostForTarget(target).pipe(Effect.orElseSucceed(() => null)),
				managerNamed: () => Effect.succeed(null),
				bindingStore,
				storage: durableObject.storage,
				...(env.BLOBS !== undefined ? { r2: env.BLOBS } : {}),
			}).pipe(Scope.provide(scope)),
		);
		this.hub = new AccountHub(durableObject, {
			accountId,
			masterSecret,
			channelGateway,
			pushProviders: pushProvidersFromEnv(env),
			...(env.PLAN !== undefined ? { plan: env.PLAN } : {}),
			...(env.BLOBS !== undefined ? { r2: env.BLOBS } : {}),
			...(env.WEB_SOCKET_PAIR_FACTORY !== undefined
				? { webSocketPairFactory: env.WEB_SOCKET_PAIR_FACTORY }
				: {}),
		});
	}

	async fetch(request: Request): Promise<Response> {
		if (!this.hub) {
			return misconfiguredResponse(this.misconfiguredMessage ?? "AccountHubObject misconfigured");
		}
		return this.hub.fetch(request);
	}

	async webSocketMessage(
		ws: WebSocketPort,
		message: string | ArrayBuffer | Uint8Array,
	): Promise<void> {
		if (!this.hub) return;
		return this.hub.webSocketMessage(ws, message);
	}

	async webSocketClose(ws: WebSocketPort, code: number): Promise<void> {
		if (!this.hub) return;
		return this.hub.webSocketClose(ws, code);
	}

	async webSocketError(ws: WebSocketPort): Promise<void> {
		if (!this.hub) return;
		return this.hub.webSocketError(ws);
	}

	async alarm(info?: { readonly retryCount?: number }): Promise<void> {
		if (!this.hub) return;
		return this.hub.alarm(info);
	}
}

export class ChannelGatewayObject {
	private readonly objectId: string;
	private readonly env: DurableObjectEnvBindings;
	private readonly stateName: string | undefined;
	private readonly durableObject: DurableObjectPort | undefined;
	private readonly masterSecret: Uint8Array<ArrayBuffer> | undefined;
	private readonly mediaSigningSecret: string | undefined;
	private readonly scope: Scope.Closeable | undefined;
	private readonly bindingStore: ChannelBindingStoreApi | undefined;
	private gatewayAccountId: string | undefined;
	private gatewayPromise: Promise<HubChannelGatewayServiceApi> | undefined;
	private readonly misconfiguredMessage: string | undefined;
	private hydrated = false;

	constructor(state: CloudflareDurableObjectState, env: DurableObjectEnvBindings) {
		this.objectId = state.id.name ?? state.id.toString();
		this.stateName = state.id.name;
		this.env = env;
		const masterSecret = deriveHubMasterSecret(this.objectId, env, "hudson/channel-gateway");
		if (!masterSecret) {
			this.misconfiguredMessage = "Missing HUB_MASTER_KEY or DEPLOYMENT_SIGNING_KEY";
			return;
		}
		const mediaSigningSecret = nonEmptySecret(env.HOOK_URL_KEY);
		if (!mediaSigningSecret || TEXT_ENCODER.encode(mediaSigningSecret).byteLength < 32) {
			this.misconfiguredMessage = "Missing or short HOOK_URL_KEY for channel media signing";
			return;
		}
		const durableObject = adaptCloudflareDurableObjectState(state);
		initializeHubSchema(durableObject.storage.sql);
		const sealedRegistry = makeSealedRegistry(durableObject.storage, masterSecret);
		const bindingStore = makeChannelBindingStore(
			durableObject.storage,
			sealedRegistry,
			this.objectId,
		);
		this.durableObject = durableObject;
		this.masterSecret = masterSecret;
		this.mediaSigningSecret = mediaSigningSecret;
		this.bindingStore = bindingStore;
		this.scope = Scope.makeUnsafe();
	}

	private buildGateway(accountId: string): Promise<HubChannelGatewayServiceApi> {
		const bindingStore = this.bindingStore;
		const durableObject = this.durableObject;
		const masterSecret = this.masterSecret;
		const mediaSigningSecret = this.mediaSigningSecret;
		const scope = this.scope;
		if (!bindingStore || !durableObject || !masterSecret || !mediaSigningSecret || !scope) {
			throw new Error(this.misconfiguredMessage ?? "ChannelGatewayObject misconfigured");
		}
		const env = this.env;
		const stateName = this.stateName;
		const resolveInboundKey = (
			target?:
				| { readonly kind: "chief" }
				| { readonly kind: "manager"; readonly projectId: string },
		) =>
			Effect.gen(function* () {
				const targetKey = target?.kind === "manager" ? `project:${target.projectId}` : "account";
				// invariant(AD-32/P1-5): resolve per-target rotated inbound HPKE key (e.g. project:<id> or account) before falling back to binding default key.
				const targetKeyInfo = yield* bindingStore
					.getTargetInboundKey(targetKey)
					.pipe(Effect.orElseSucceed(() => undefined));
				if (targetKeyInfo !== undefined) {
					return { key: targetKeyInfo.publicKey, epoch: targetKeyInfo.epoch };
				}
				const bindings = yield* bindingStore.listBindings().pipe(Effect.orElseSucceed(() => []));
				const withKey = bindings.find(
					(b) => typeof b.inboundPublicKey === "string" && b.inboundPublicKey.length > 0,
				);
				if (withKey?.inboundPublicKey) {
					try {
						const decoded = base64UrlDecode(withKey.inboundPublicKey);
						if (decoded.byteLength === 65 && decoded[0] === 0x04) {
							return { key: decoded, epoch: withKey.inboundEpoch ?? 1 };
						}
					} catch {}
				}
				const persisted = yield* bindingStore.loadOrCreateInboundKey();
				return { key: persisted.publicKey, epoch: persisted.epoch };
			}).pipe(Effect.orDie);

		const resolveHost = (
			target: { readonly kind: "chief" } | { readonly kind: "manager"; readonly projectId: string },
		) =>
			Effect.gen(function* () {
				const localHost = yield* bindingStore
					.resolveHostForTarget(target, stateName)
					.pipe(Effect.orElseSucceed(() => null));
				if (localHost) return localHost;
				if (!env.HUB) return null;
				const bindings = yield* bindingStore.listBindings().pipe(Effect.orElseSucceed(() => []));
				const primary = bindings[0];
				if (!primary) return null;
				const hubNs =
					primary.jurisdiction === "eu" && env.HUB.jurisdiction
						? env.HUB.jurisdiction("eu")
						: env.HUB;
				const res = yield* Effect.tryPromise({
					try: () =>
						hubNs.getByName(primary.accountId).fetch(
							new Request("https://hub.internal/_internal/channels/host", {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ target, bindingId: primary.bindingId }),
							}),
						),
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null));
				if (!res?.ok) return null;
				const parsed = yield* Effect.tryPromise({
					try: () => res.json() as Promise<{ readonly hostId?: string | null }>,
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null));
				return typeof parsed?.hostId === "string" ? parsed.hostId : null;
			});

		return Effect.runPromise(
			makeHubChannelGateway({
				accountId,
				ingressKey: masterSecret,
				mediaSigningSecret,
				inboundPublicKey: resolveInboundKey,
				hostFor: resolveHost,
				managerNamed: () => Effect.succeed(null),
				bindingStore,
				storage: durableObject.storage,
				...(env.BLOBS !== undefined ? { r2: env.BLOBS } : {}),
			}).pipe(Scope.provide(scope)),
		);
	}

	private async ensureGateway(preferredAccountId?: string): Promise<HubChannelGatewayServiceApi> {
		if (!this.bindingStore) {
			throw new Error(this.misconfiguredMessage ?? "ChannelGatewayObject misconfigured");
		}
		const bindings = await Effect.runPromise(
			this.bindingStore.listBindings().pipe(Effect.orElseSucceed(() => [])),
		);
		// invariant(AD-32): channel HPKE AAD MUST bind to the owning accountId, never the bindingId/objectId
		const targetAccountId = bindings[0]?.accountId ?? preferredAccountId ?? this.objectId;
		if (!this.gatewayPromise || this.gatewayAccountId !== targetAccountId) {
			this.gatewayAccountId = targetAccountId;
			this.gatewayPromise = this.buildGateway(targetAccountId);
			this.hydrated = false;
		}
		const gateway = await this.gatewayPromise;
		await this.ensureHydrated(gateway);
		return gateway;
	}

	private async ensureHomeEpochInitialized(
		gateway: HubChannelGatewayServiceApi,
		hostId: string,
		preferredEpoch?: number,
	): Promise<void> {
		const targetEpoch =
			typeof preferredEpoch === "number" &&
			Number.isSafeInteger(preferredEpoch) &&
			preferredEpoch >= 1
				? preferredEpoch
				: 1;
		const existing = await Effect.runPromise(
			gateway.inner.storage
				.read((state) => Effect.succeed(state.moves.get("account")))
				.pipe(Effect.orElseSucceed(() => undefined)),
		);
		// invariant(AD-32): channel delivery offers must stamp epoch >= 1 (never 0) and never downgrade a higher settled epoch
		if (
			!existing ||
			existing.epoch < 1 ||
			(existing.state === "settled" && targetEpoch > existing.epoch)
		) {
			await Effect.runPromise(
				gateway.inner.delivery
					.setHomeMoveState({
						targetKey: "account",
						hostId,
						epoch: Math.max(1, targetEpoch),
						state: "settled",
					})
					.pipe(Effect.ignore),
			);
		}
	}

	private async ensureHydrated(gateway: HubChannelGatewayServiceApi): Promise<void> {
		if (this.hydrated || !this.bindingStore) return;
		this.hydrated = true;
		const store = this.bindingStore;
		const adapterFactory = this.env.CHANNEL_ADAPTER_FACTORY ?? acquireProductionChannelAdapter;
		const bindings = await Effect.runPromise(
			store.listBindings().pipe(Effect.orElseSucceed(() => [])),
		);
		for (const binding of bindings) {
			const credentials =
				(await Effect.runPromise(
					store
						.openBindingCredentials(binding.bindingId)
						.pipe(Effect.orElseSucceed(() => undefined)),
				)) ?? {};
			await Effect.runPromise(
				gateway.inner
					.registerBinding(
						{
							bindingId: binding.bindingId,
							platform: binding.platform,
							runtime: binding.runtime,
							generation: binding.generation,
							strangerPolicy: binding.strangerPolicy,
							credentials,
							...(binding.linkAddress !== undefined ? { linkAddress: binding.linkAddress } : {}),
						},
						adapterFactory,
					)
					.pipe(Effect.ignore),
			);
			if (binding.hostId) {
				await this.ensureHomeEpochInitialized(gateway, binding.hostId, binding.homeEpoch ?? 1);
			}
		}
	}

	async getGateway(): Promise<HubChannelGatewayServiceApi> {
		return this.ensureGateway();
	}

	async fetch(request: Request): Promise<Response> {
		if (!this.bindingStore || !this.durableObject) {
			return misconfiguredResponse(
				this.misconfiguredMessage ?? "ChannelGatewayObject misconfigured",
			);
		}
		const store = this.bindingStore;
		const url = new URL(request.url);
		const adapterFactory = this.env.CHANNEL_ADAPTER_FACTORY ?? acquireProductionChannelAdapter;

		if (url.pathname === "/_internal/gateway/state" && request.method === "GET") {
			const inboundKey = await Effect.runPromise(store.getInboundKey());
			const bindings = await Effect.runPromise(store.listBindings());
			const notices = await Effect.runPromise(store.listPersistedNotices());
			const primaryWithKey = bindings.find(
				(b) => typeof b.inboundPublicKey === "string" && b.inboundPublicKey.length > 0,
			);
			return Response.json(
				{
					objectId: this.objectId,
					inboundPublicKey:
						primaryWithKey?.inboundPublicKey ?? inboundKey?.publicKeyBase64Url ?? null,
					inboundEpoch: primaryWithKey?.inboundEpoch ?? inboundKey?.epoch ?? null,
					bindings,
					notices,
				},
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		if (url.pathname === "/_internal/notices" && request.method === "GET") {
			const gateway = await this.ensureGateway();
			const persisted = await Effect.runPromise(store.listPersistedNotices());
			const live = gateway.listNotices();
			const seen = new Set<string>();
			const notices = [...persisted, ...live].filter((n) => {
				if (seen.has(n.noticeId)) return false;
				seen.add(n.noticeId);
				return true;
			});
			return Response.json({ notices }, { status: 200, headers: { "cache-control": "no-store" } });
		}

		if (url.pathname === "/_internal/bindings" && request.method === "POST") {
			let body: {
				readonly bindingId?: string;
				readonly accountId?: string;
				readonly jurisdiction?: "default" | "eu";
				readonly platform?: unknown;
				readonly runtime?: HubChannelBindingRuntime;
				readonly generation?: number;
				readonly hostId?: string;
				readonly homeEpoch?: number;
				readonly strangerPolicy?: HubChannelStrangerPolicy;
				readonly credentials?: Readonly<Record<string, string>>;
				readonly linkAddress?: string | null;
				readonly inboundPublicKey?: string;
				readonly inboundEpoch?: number;
			};
			try {
				body = (await request.json()) as typeof body;
			} catch {
				return Response.json(
					{ error: "invalid_request", message: "Invalid binding JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			if (!body.bindingId || !body.accountId || !isChannelPlatform(body.platform)) {
				return Response.json(
					{ error: "invalid_request", message: "Missing bindingId, accountId, or platform" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			// invariant(AD-32): a channel binding cannot be overwritten by a different account
			const existingBinding = await Effect.runPromise(store.getBinding(body.bindingId));
			if (existingBinding && existingBinding.accountId !== body.accountId) {
				return Response.json(
					{ error: "forbidden", message: "Channel binding belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const existingAny = await Effect.runPromise(store.listBindings());
			const foreignOwner = existingAny.find((b) => b.accountId !== body.accountId);
			if (foreignOwner) {
				return Response.json(
					{ error: "forbidden", message: "Channel gateway belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const persistedKey = await Effect.runPromise(store.loadOrCreateInboundKey());
			const inboundPublicKey = body.inboundPublicKey ?? persistedKey.publicKeyBase64Url;
			const inboundEpoch = body.inboundEpoch ?? persistedKey.epoch;
			const credentials = body.credentials ?? {};
			const runtime: HubChannelBindingRuntime =
				body.runtime === "listener" || body.runtime === "local" ? body.runtime : "gateway";
			const generation =
				typeof body.generation === "number" &&
				Number.isSafeInteger(body.generation) &&
				body.generation >= 1
					? body.generation
					: 1;
			const strangerPolicy: HubChannelStrangerPolicy =
				body.strangerPolicy === "ignore" ? "ignore" : "pairing";
			const saved = await Effect.runPromise(
				store.saveBinding({
					binding: {
						bindingId: body.bindingId,
						accountId: body.accountId,
						jurisdiction: body.jurisdiction === "eu" ? "eu" : "default",
						platform: body.platform,
						runtime,
						generation,
						...(body.hostId !== undefined ? { hostId: body.hostId } : {}),
						...(typeof body.homeEpoch === "number" &&
						Number.isSafeInteger(body.homeEpoch) &&
						body.homeEpoch >= 1
							? { homeEpoch: body.homeEpoch }
							: {}),
						strangerPolicy,
						...(body.linkAddress !== undefined ? { linkAddress: body.linkAddress } : {}),
						inboundPublicKey,
						inboundEpoch,
					},
					credentials,
				}),
			);
			const gateway = await this.ensureGateway(saved.accountId);
			await Effect.runPromise(
				gateway.inner.registerBinding(
					{
						bindingId: saved.bindingId,
						platform: saved.platform,
						runtime: saved.runtime,
						generation: saved.generation,
						strangerPolicy: saved.strangerPolicy,
						credentials,
						...(saved.linkAddress !== undefined ? { linkAddress: saved.linkAddress } : {}),
					},
					adapterFactory,
				),
			);
			if (saved.hostId) {
				await this.ensureHomeEpochInitialized(gateway, saved.hostId, saved.homeEpoch ?? 1);
			}
			return Response.json(saved, { status: 201, headers: { "cache-control": "no-store" } });
		}

		if (url.pathname === "/_internal/epoch" && request.method === "POST") {
			const callerAccount = request.headers.get("x-hudson-account");
			const bindings = await Effect.runPromise(store.listBindings());
			const primary = bindings[0];
			if (!primary) {
				return Response.json(
					{ error: "not_found", message: "Channel binding not found" },
					{ status: 404, headers: { "cache-control": "no-store" } },
				);
			}
			if (!callerAccount || primary.accountId !== callerAccount) {
				return Response.json(
					{ error: "forbidden", message: "Channel gateway belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			let body: {
				readonly targetKey?: string;
				readonly hostId?: string;
				readonly epoch?: number;
				readonly state?: "moving" | "settled";
				readonly inboundPublicKey?: string;
				readonly inboundEpoch?: number;
			};
			try {
				body = (await request.json()) as typeof body;
			} catch {
				return Response.json(
					{ error: "invalid_request", message: "Invalid epoch JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			if (
				typeof body.hostId !== "string" ||
				body.hostId.trim().length === 0 ||
				typeof body.epoch !== "number" ||
				!Number.isSafeInteger(body.epoch) ||
				body.epoch < 1
			) {
				return Response.json(
					{
						error: "invalid_request",
						message: "hostId and positive integer epoch >= 1 are required",
					},
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			if (body.state !== undefined && body.state !== "moving" && body.state !== "settled") {
				return Response.json(
					{ error: "invalid_request", message: "Invalid home move state" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			let validatedInboundPublicKey: string | undefined;
			if (body.inboundPublicKey !== undefined) {
				if (typeof body.inboundPublicKey !== "string" || body.inboundPublicKey.length === 0) {
					return Response.json(
						{ error: "invalid_request", message: "Invalid inboundPublicKey" },
						{ status: 400, headers: { "cache-control": "no-store" } },
					);
				}
				try {
					const decoded = base64UrlDecode(body.inboundPublicKey);
					if (decoded.byteLength !== 65 || decoded[0] !== 0x04) {
						return Response.json(
							{
								error: "invalid_request",
								message: "inboundPublicKey must be an uncompressed P-256 point",
							},
							{ status: 400, headers: { "cache-control": "no-store" } },
						);
					}
					validatedInboundPublicKey = body.inboundPublicKey;
				} catch {
					return Response.json(
						{ error: "invalid_request", message: "Invalid base64url inboundPublicKey" },
						{ status: 400, headers: { "cache-control": "no-store" } },
					);
				}
			}
			const validatedInboundEpoch =
				typeof body.inboundEpoch === "number" &&
				Number.isSafeInteger(body.inboundEpoch) &&
				body.inboundEpoch >= 1
					? body.inboundEpoch
					: undefined;
			const targetKey = normalizeMoveTargetKey(
				typeof body.targetKey === "string" && body.targetKey.trim().length > 0
					? body.targetKey
					: "account",
			);
			const moveState: "moving" | "settled" = body.state ?? "settled";
			const hostId = body.hostId.trim();
			const epoch = body.epoch;
			const callerKind = request.headers.get("x-hudson-caller-kind");
			const callerHostId = request.headers.get("x-hudson-caller-host-id");
			const placementVerified = request.headers.get("x-hudson-placement-verified") === "1";
			const verifiedPlacementThreadId =
				request.headers.get("x-hudson-placement-thread")?.trim() || undefined;
			const requestedThreadId =
				typeof (body as { readonly threadId?: unknown }).threadId === "string" &&
				(body as { readonly threadId: string }).threadId.trim().length > 0
					? (body as { readonly threadId: string }).threadId.trim()
					: undefined;
			if (callerKind === "host" && (!callerHostId || callerHostId !== hostId)) {
				return Response.json(
					{ error: "forbidden", message: "Host caller may only sync its own hostId" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const gateway = await this.ensureGateway(primary.accountId);
			const existingMove = await Effect.runPromise(
				gateway.inner.storage
					.read((state) => Effect.succeed(lookupMoveState(state.moves, targetKey)))
					.pipe(Effect.orElseSucceed(() => undefined)),
			);
			const boundThreadId = await Effect.runPromise(
				store.getTargetThreadId(targetKey).pipe(Effect.orElseSucceed(() => undefined)),
			);
			const currentEpoch =
				existingMove?.epoch ?? (targetKey === "account" ? (primary.homeEpoch ?? 1) : 1);
			const currentHostId =
				existingMove?.hostId ?? (targetKey === "account" ? primary.hostId : undefined);
			const currentState = existingMove?.state ?? "settled";
			// invariant(AD-32/P1-6): never downgrade home epoch, never reassign host without epoch bump, enforce bound thread ownership and universal +16 host step ceiling.
			if (
				callerKind === "host" &&
				moveState === "moving" &&
				currentHostId &&
				currentHostId !== callerHostId
			) {
				return Response.json(
					{ error: "forbidden", message: "Only the current home host may mark moving" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			if (epoch < currentEpoch) {
				return Response.json(
					{ error: "stale_epoch", message: `Epoch ${epoch} trails current epoch ${currentEpoch}` },
					{ status: 409, headers: { "cache-control": "no-store" } },
				);
			}
			if (epoch === currentEpoch) {
				if (currentHostId && currentHostId !== hostId) {
					return Response.json(
						{ error: "conflict", message: `Cannot change home host at epoch ${currentEpoch}` },
						{ status: 409, headers: { "cache-control": "no-store" } },
					);
				}
				if (currentState === "settled" && moveState === "moving") {
					return Response.json(
						{ error: "conflict", message: `Cannot revert settled epoch ${currentEpoch} to moving` },
						{ status: 409, headers: { "cache-control": "no-store" } },
					);
				}
			}
			if (callerKind === "host") {
				if (epoch > currentEpoch + 16) {
					return Response.json(
						{
							error: "forbidden",
							message: `Host epoch jump (${epoch}) exceeds maximum step from ${currentEpoch}`,
						},
						{ status: 403, headers: { "cache-control": "no-store" } },
					);
				}
				if (
					boundThreadId !== undefined &&
					(!placementVerified || verifiedPlacementThreadId !== boundThreadId)
				) {
					return Response.json(
						{
							error: "forbidden",
							message: `Channel target ${targetKey} is bound to thread ${boundThreadId}; host epoch update requires a verified placement for that thread`,
						},
						{ status: 403, headers: { "cache-control": "no-store" } },
					);
				}
				if (boundThreadId === undefined && requestedThreadId !== undefined && !placementVerified) {
					return Response.json(
						{
							error: "forbidden",
							message: `Initial target binding for ${targetKey} requires an authoritative settled placement`,
						},
						{ status: 403, headers: { "cache-control": "no-store" } },
					);
				}
				if (currentHostId && currentHostId !== hostId) {
					if (!placementVerified || moveState !== "settled") {
						return Response.json(
							{
								error: "forbidden",
								message: "Cross-host home takeover requires an authoritative settled placement",
							},
							{ status: 403, headers: { "cache-control": "no-store" } },
						);
					}
				}
			}
			const moveResult = await Effect.runPromise(
				gateway.inner.delivery
					.setHomeMoveState({
						targetKey,
						hostId,
						epoch,
						state: moveState,
					})
					.pipe(Effect.result),
			);
			if (moveResult._tag === "Failure") {
				return Response.json(
					{
						error: moveResult.failure.code === "epoch_fenced" ? "stale_epoch" : "invalid_request",
						message: moveResult.failure.message,
					},
					{
						status: moveResult.failure.code === "epoch_fenced" ? 409 : 400,
						headers: { "cache-control": "no-store" },
					},
				);
			}
			const effectiveThreadId =
				callerKind === "host"
					? verifiedPlacementThreadId
					: (verifiedPlacementThreadId ?? requestedThreadId);
			if (
				effectiveThreadId !== undefined &&
				(boundThreadId === undefined || callerKind !== "host")
			) {
				await Effect.runPromise(
					store.setTargetThreadId({ targetKey, threadId: effectiveThreadId }),
				);
			}
			if (validatedInboundPublicKey !== undefined) {
				await Effect.runPromise(
					store.setTargetInboundKey({
						targetKey,
						hostId,
						publicKeyBase64Url: validatedInboundPublicKey,
						epoch: validatedInboundEpoch ?? 1,
					}),
				);
			}
			if (targetKey === "account") {
				for (const binding of bindings) {
					const nextInboundPublicKey = validatedInboundPublicKey ?? binding.inboundPublicKey;
					const nextInboundEpoch =
						validatedInboundPublicKey !== undefined
							? (validatedInboundEpoch ?? binding.inboundEpoch ?? 1)
							: (validatedInboundEpoch ?? binding.inboundEpoch);
					await Effect.runPromise(
						store.saveBinding({
							binding: {
								bindingId: binding.bindingId,
								accountId: binding.accountId,
								jurisdiction: binding.jurisdiction,
								platform: binding.platform,
								runtime: binding.runtime,
								generation: binding.generation,
								hostId,
								homeEpoch: epoch,
								strangerPolicy: binding.strangerPolicy,
								...(binding.linkAddress !== undefined ? { linkAddress: binding.linkAddress } : {}),
								...(nextInboundPublicKey !== undefined
									? { inboundPublicKey: nextInboundPublicKey }
									: {}),
								...(nextInboundEpoch !== undefined ? { inboundEpoch: nextInboundEpoch } : {}),
							},
						}),
					);
				}
			}
			return Response.json(
				{
					bindingId: primary.bindingId,
					targetKey,
					hostId,
					epoch,
					state: moveState,
					...(validatedInboundPublicKey !== undefined
						? { inboundPublicKey: validatedInboundPublicKey }
						: {}),
					...(validatedInboundEpoch !== undefined ? { inboundEpoch: validatedInboundEpoch } : {}),
				},
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		const deleteBindingMatch = /^\/_internal\/bindings\/([^/]+)$/u.exec(url.pathname);
		if (deleteBindingMatch?.[1] && request.method === "DELETE") {
			const bindingId = deleteBindingMatch[1];
			const callerAccount =
				request.headers.get("x-hudson-account") ?? url.searchParams.get("account");
			const existingBinding = await Effect.runPromise(store.getBinding(bindingId));
			if (existingBinding && (!callerAccount || existingBinding.accountId !== callerAccount)) {
				return Response.json(
					{ error: "forbidden", message: "Cannot unbind another account's channel binding" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const gateway = await this.ensureGateway(existingBinding?.accountId);
			await Effect.runPromise(gateway.inner.unbindBinding(bindingId).pipe(Effect.ignore));
			const deleted = await Effect.runPromise(store.deleteBinding(bindingId));
			return Response.json(
				{ unbound: deleted, bindingId },
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		if (url.pathname === "/_internal/link-code" && request.method === "POST") {
			const callerAccount = request.headers.get("x-hudson-account");
			let body: {
				readonly bindingId?: string;
				readonly mintedBy?: string;
				readonly requestId?: string | null;
			};
			try {
				body = (await request.json()) as typeof body;
			} catch {
				return Response.json(
					{ error: "invalid_request", message: "Invalid link-code JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			const targetBindingId = body.bindingId ?? this.objectId;
			const binding = await Effect.runPromise(store.getBinding(targetBindingId));
			if (!binding) {
				return Response.json(
					{ error: "not_found", message: "Channel binding not found" },
					{ status: 404, headers: { "cache-control": "no-store" } },
				);
			}
			if (!callerAccount || binding.accountId !== callerAccount) {
				return Response.json(
					{ error: "forbidden", message: "Channel binding belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const gateway = await this.ensureGateway(binding.accountId);
			const minted = await Effect.runPromise(
				gateway.mintLinkCode({
					bindingId: binding.bindingId,
					mintedBy: body.mintedBy ?? callerAccount,
					...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
				}),
			);
			return Response.json(minted, { status: 201, headers: { "cache-control": "no-store" } });
		}

		if (url.pathname === "/_internal/identities" && request.method === "POST") {
			const callerAccount = request.headers.get("x-hudson-account");
			let body: {
				readonly bindingId?: string;
				readonly platformUserId?: string;
				readonly principalKind?: "owner" | "known_contact";
				readonly principalId?: string;
				readonly display?: string | null;
			};
			try {
				body = (await request.json()) as typeof body;
			} catch {
				return Response.json(
					{ error: "invalid_request", message: "Invalid identity JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			const targetBindingId = body.bindingId ?? this.objectId;
			const binding = await Effect.runPromise(store.getBinding(targetBindingId));
			if (!binding) {
				return Response.json(
					{ error: "not_found", message: "Channel binding not found" },
					{ status: 404, headers: { "cache-control": "no-store" } },
				);
			}
			if (!callerAccount || binding.accountId !== callerAccount) {
				return Response.json(
					{ error: "forbidden", message: "Channel binding belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			if (!body.platformUserId || !body.principalId) {
				return Response.json(
					{ error: "invalid_request", message: "Missing platformUserId or principalId" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			const gateway = await this.ensureGateway(binding.accountId);
			const linked = await Effect.runPromise(
				gateway.linkIdentity({
					bindingId: binding.bindingId,
					platformUserId: body.platformUserId,
					principalKind: body.principalKind === "known_contact" ? "known_contact" : "owner",
					principalId: body.principalId,
					...(body.display !== undefined ? { display: body.display } : {}),
				}),
			);
			return Response.json(linked, { status: 201, headers: { "cache-control": "no-store" } });
		}

		if (url.pathname === "/_internal/output" && request.method === "POST") {
			const account = request.headers.get("x-hudson-account");
			const binding = (await Effect.runPromise(store.listBindings()))[0];
			if (
				!account ||
				!binding ||
				binding.accountId !== account ||
				request.headers.get("x-hudson-caller-kind") !== "host"
			)
				return Response.json({}, { status: 403 });
			const body = await request.json().catch(() => null);
			const gateway = await this.ensureGateway(account);
			return Effect.runPromise(
				isHubChannelBriefing(body)
					? acceptHubChannelBriefing(gateway.inner, binding.bindingId, body)
					: acceptHubChannelOutput(gateway.inner, binding.bindingId, body, {
							accountId: account,
							...(this.env.BLOBS ? { r2: this.env.BLOBS } : {}),
						}),
			);
		}
		if (url.pathname === "/_internal/decision" && request.method === "POST") {
			const host = request.headers.get("x-hudson-caller-host-id"),
				account = request.headers.get("x-hudson-account");
			const binding = (await Effect.runPromise(store.listBindings()))[0];
			if (!host || !account || !binding || request.headers.get("x-hudson-caller-kind") !== "host")
				return Response.json({}, { status: 403 });
			try {
				const data = Schema.decodeUnknownSync(RoutedDecision)(await request.json(), {
					onExcessProperty: "error",
				});
				const thread = await Effect.runPromise(
					store.getTargetThreadId(
						normalizeMoveTargetKey(
							data.scope.startsWith("acct_") ? "account" : `project:${data.scope}`,
						),
					),
				);
				if (thread !== data.seat.thread) return Response.json({}, { status: 403 });
				const gateway = await this.ensureGateway(account);
				const receipt = await Effect.runPromise(
					publishHomeDecision(
						gateway.inner,
						account,
						binding.bindingId,
						host,
						{ scope: data.scope, seat: data.seat, card: data.card, createdAt: data.createdAt },
						this.env.DEPLOYMENT_ORIGIN ?? "",
						(link) => signDecisionHandoff(link, data.room, this.env.TICKET_KEY ?? ""),
					),
				);
				return Response.json({ published: receipt.state === "sent" && receipt.copies.length > 0 });
			} catch {
				return Response.json({}, { status: 409 });
			}
		}
		if (
			(url.pathname === "/_internal/offers" && request.method === "GET") ||
			(url.pathname === "/_internal/offers/flush" && request.method === "POST")
		) {
			const callerAccount = request.headers.get("x-hudson-account");
			const bindings = await Effect.runPromise(store.listBindings());
			const primary = bindings[0];
			if (!primary) {
				return Response.json(
					{ offers: [] },
					{ status: 200, headers: { "cache-control": "no-store" } },
				);
			}
			if (!callerAccount || primary.accountId !== callerAccount) {
				return Response.json(
					{ error: "forbidden", message: "Channel gateway belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const callerHostId = request.headers.get("x-hudson-caller-host-id");
			const requestedHostId = url.searchParams.get("host") ?? undefined;
			if (callerHostId && requestedHostId && requestedHostId !== callerHostId) {
				return Response.json(
					{ error: "forbidden", message: "Host caller cannot poll offers for another host" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const hostId = callerHostId ?? requestedHostId;
			const forceImmediate = request.method === "POST" || url.searchParams.get("flush") === "1";
			const gateway = await this.ensureGateway(primary.accountId);
			const offered = await Effect.runPromise(
				gateway.offerReadyBursts({
					...(hostId !== undefined ? { hostId } : {}),
					forceImmediate,
				}),
			);
			if (offered.nextDueAt !== null) {
				await this.setAlarmIfEarlier(offered.nextDueAt);
			}
			return Response.json(
				{ offers: offered.offers, nextDueAt: offered.nextDueAt },
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		const ackMatch = /^\/_internal\/offers\/([^/]+)\/ack$/u.exec(url.pathname);
		if (ackMatch?.[1] && request.method === "POST") {
			const burstId = ackMatch[1];
			const callerAccount = request.headers.get("x-hudson-account");
			const callerHostId = request.headers.get("x-hudson-caller-host-id");
			const bindings = await Effect.runPromise(store.listBindings());
			const primary = bindings[0];
			if (!primary) {
				return Response.json(
					{ error: "not_found", message: "Channel binding not found" },
					{ status: 404, headers: { "cache-control": "no-store" } },
				);
			}
			if (!callerAccount || primary.accountId !== callerAccount) {
				return Response.json(
					{ error: "forbidden", message: "Channel gateway belongs to another account" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			let body: {
				readonly hostId?: string;
				readonly state?: "delivered" | "consumed" | "failed";
				readonly submissionId?: string;
			};
			try {
				body = (await request.json()) as typeof body;
			} catch {
				return Response.json(
					{ error: "invalid_request", message: "Invalid offer ack JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			if (
				!body.hostId ||
				(body.state !== "delivered" && body.state !== "consumed" && body.state !== "failed")
			) {
				return Response.json(
					{ error: "invalid_request", message: "Missing hostId or valid state" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			if (callerHostId && body.hostId !== callerHostId) {
				return Response.json(
					{ error: "forbidden", message: "Host caller cannot acknowledge another host's burst" },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			const gateway = await this.ensureGateway(primary.accountId);
			const ackResult = await Effect.runPromise(
				gateway
					.acknowledgeBurstOffer({
						hostId: body.hostId,
						burstId,
						state: body.state,
						...(body.submissionId !== undefined ? { submissionId: body.submissionId } : {}),
					})
					.pipe(Effect.result),
			);
			if (ackResult._tag === "Failure") {
				return Response.json(
					{ error: ackResult.failure.code, message: ackResult.failure.message },
					{ status: ackResult.failure.status, headers: { "cache-control": "no-store" } },
				);
			}
			return Response.json(ackResult.success, {
				status: 200,
				headers: { "cache-control": "no-store" },
			});
		}

		const match = /^\/ch\/([^/]+)$/u.exec(url.pathname);
		const bindingId = match?.[1] ?? request.headers.get("x-hudson-channel-binding");
		if (!bindingId) {
			return Response.json(
				{ error: "not_found", message: "Unknown channel gateway route" },
				{ status: 404, headers: { "cache-control": "no-store" } },
			);
		}
		const gateway = await this.ensureGateway();
		const res = await Effect.runPromise(
			handleChannelGatewayHttpRequest(gateway, request, bindingId),
		);
		if (res.ok) {
			await this.signalHosts(bindingId);
			try {
				const parsed = (await res.clone().json()) as { readonly nextDueAt?: number };
				if (typeof parsed.nextDueAt === "number" && Number.isFinite(parsed.nextDueAt)) {
					await this.setAlarmIfEarlier(parsed.nextDueAt);
				}
			} catch {}
		}
		return res;
	}

	async alarm(): Promise<void> {
		if (!this.bindingStore || !this.durableObject) return;
		const bindings = await Effect.runPromise(this.bindingStore.listBindings());
		if (bindings.length === 0) return;
		const gateway = await this.ensureGateway(bindings[0]?.accountId);
		const offered = await Effect.runPromise(gateway.offerReadyBursts({ forceImmediate: false }));
		if (offered.offers.length > 0) {
			const targets = new Map(offered.offers.map((o) => [`${o.bindingId}\n${o.hostId}`, o]));
			for (const offer of targets.values()) await this.signalHosts(offer.bindingId, offer.hostId);
		}
		if (offered.nextDueAt !== null) {
			await this.setAlarmIfEarlier(offered.nextDueAt);
		}
	}

	private async setAlarmIfEarlier(candidateMs: number): Promise<void> {
		if (!this.durableObject || !Number.isFinite(candidateMs)) return;
		const existing = await this.durableObject.storage.getAlarm();
		if (existing === null || candidateMs < existing) {
			await this.durableObject.storage.setAlarm(candidateMs);
		}
	}

	private async signalHosts(bindingId: string, hostId?: string): Promise<void> {
		const hub = this.env.HUB;
		if (!hub || !this.bindingStore) return;
		const bindings = await Effect.runPromise(
			this.bindingStore.listBindings().pipe(Effect.orElseSucceed(() => [])),
		);
		const primary = bindings[0];
		if (!primary) return;
		const hubNs = primary.jurisdiction === "eu" && hub.jurisdiction ? hub.jurisdiction("eu") : hub;
		await hubNs
			.getByName(primary.accountId)
			.fetch(
				new Request("https://hub.internal/_internal/hosts/signal", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ bindingId, ...(hostId ? { hostId } : {}) }),
				}),
			)
			.catch(() => undefined);
	}
}

export class IngestShardObject {
	readonly durableObject: DurableObjectPort | undefined;
	readonly shard: ReturnType<typeof makeIngestShardService> | undefined;
	readonly emailRoutes: ReturnType<typeof makeInboundEmailRoutesService> | undefined;
	readonly auth: ReturnType<typeof makeAuthService> | undefined;
	private readonly misconfiguredMessage: string | undefined;

	constructor(state: CloudflareDurableObjectState, env: DurableObjectEnvBindings) {
		const shardId = state.id.name ?? state.id.toString();
		const masterSecret = deriveHubMasterSecret(shardId, env, "hudson/ingest-shard");
		if (!masterSecret) {
			this.misconfiguredMessage = "Missing HUB_MASTER_KEY or DEPLOYMENT_SIGNING_KEY";
			return;
		}
		this.durableObject = adaptCloudflareDurableObjectState(state);
		initializeHubSchema(this.durableObject.storage.sql);
		const sealedRegistry = makeSealedRegistry(this.durableObject.storage, masterSecret);
		const eventIntake = makeEventIntakeService(this.durableObject.storage, sealedRegistry, {
			...(env.BLOBS !== undefined ? { r2: env.BLOBS } : {}),
		});
		this.shard = makeIngestShardService(this.durableObject.storage);
		this.emailRoutes = makeInboundEmailRoutesService(this.durableObject.storage, eventIntake);
		this.auth = makeAuthService(this.durableObject.storage);
	}

	async fetch(request: Request): Promise<Response> {
		if (!this.durableObject || !this.shard || !this.emailRoutes || !this.auth) {
			return misconfiguredResponse(this.misconfiguredMessage ?? "IngestShardObject misconfigured");
		}
		return Effect.runPromise(
			handleIngestShardHttpRequest({
				storage: this.durableObject.storage,
				shard: this.shard,
				emailRoutes: this.emailRoutes,
				auth: this.auth,
				request,
			}),
		);
	}

	async alarm(): Promise<void> {
		return undefined;
	}
}

export class SandboxKeeperObject {
	readonly durableObject: DurableObjectPort | undefined;
	readonly keeper: ReturnType<typeof makeSandboxKeeperService> | undefined;
	readonly auth: ReturnType<typeof makeAuthService> | undefined;
	private readonly misconfiguredMessage: string | undefined;

	constructor(state: CloudflareDurableObjectState, env: DurableObjectEnvBindings) {
		const keeperName = state.id.name ?? state.id.toString();
		const masterSecret = deriveKeeperSecret(keeperName, env);
		if (!masterSecret) {
			this.misconfiguredMessage = "Missing KEEPER_KEY or HUB_MASTER_KEY";
			return;
		}
		this.durableObject = adaptCloudflareDurableObjectState(state);
		initializeHubSchema(this.durableObject.storage.sql);
		const sealedRegistry = makeSealedRegistry(this.durableObject.storage, masterSecret);
		this.keeper = makeSandboxKeeperService(this.durableObject.storage, sealedRegistry);
		this.auth = makeAuthService(this.durableObject.storage);
	}

	async fetch(request: Request): Promise<Response> {
		if (!this.keeper || !this.auth) {
			return misconfiguredResponse(
				this.misconfiguredMessage ?? "SandboxKeeperObject misconfigured",
			);
		}
		return Effect.runPromise(handleKeeperHttpRequest(this.keeper, request, { auth: this.auth }));
	}

	async alarm(): Promise<void> {
		return undefined;
	}
}
