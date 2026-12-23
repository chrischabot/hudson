import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type OpenAI from "openai";
import type { CatalogueServiceApi } from "../catalogue.ts";
import { parseSseStream, type SseFrame } from "../sse.ts";
import {
	createHudsonGuardedFetch,
	type HudsonGuardedFetchConfig,
	parseRetryAfterMs,
	type UnderlyingFetch,
} from "../transport.ts";
import {
	CredentialError,
	EVENT_IDLE_TIMEOUT_MS,
	HEADER_TIMEOUT_MS,
	InferenceConfigError,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceRequestFrame,
	InferenceRetryDeferred,
	type InferenceStreamEvent,
	isLoopbackInferenceEndpoint,
	isSubscriptionToken,
	type ModelCapabilities,
	OPENAI_API_RESOURCE,
	OPENAI_RESPONSES_PATH,
	type RunnerBinding,
	type RunnerCredentials,
	type TokenGrant,
	TransportError,
} from "../types.ts";
import {
	createResponsesWebSocket,
	defaultResponsesWebSocketUrl,
	type ResponsesWebSocketSession,
	type ResponsesWebSocketTransport,
	shouldFallbackToHttp,
} from "../websocket.ts";
import { collectCompleteFromStream, isPlainRecord } from "./common.ts";
import { classifyProviderFailure } from "./failures.ts";
import {
	type HostedSearchBinding,
	prepareHostedSearch,
	withHostedSearch,
} from "./hosted-search.ts";
import { finalizeOpenAIResponsesRequest } from "./openai-request.ts";
import { observeOpenAIResponsesStream } from "./openai-stream.ts";

const requestFrame = ({
	byteLength,
	sectionDigests,
	itemDigests,
}: InferenceRequestFrame): InferenceRequestFrame => ({ byteLength, sectionDigests, itemDigests });

export interface OpenAIResponsesProviderConfig {
	readonly catalogue?: Pick<CatalogueServiceApi, "capabilitiesForModel">;
	readonly credentials?: RunnerCredentials;
	readonly binding?: RunnerBinding;
	readonly getGrant?: (
		request: InferenceRequest,
	) => Effect.Effect<TokenGrant, InferenceProviderError>;
	readonly baseURL?: string;
	readonly baseFetch?: UnderlyingFetch;
	readonly defaultHeaders?: Record<string, string>;
	readonly capabilities?: Partial<ModelCapabilities> | (() => Partial<ModelCapabilities>);
	readonly headerTimeoutMs?: number;
	readonly eventIdleTimeoutMs?: number;
	readonly clock?: Clock.Clock;
	readonly onSdkClientCreated?: (client: OpenAI) => void;
	readonly webSocket?: ResponsesWebSocketTransport;
	readonly hostedSearch?: HostedSearchBinding;
}

export function makeOpenAIResponsesProvider(
	config: OpenAIResponsesProviderConfig,
): InferenceProviderService {
	return createResponsesProvider(config, false);
}

export function makeHostResponsesProvider(
	config: OpenAIResponsesProviderConfig,
): InferenceProviderService {
	return createResponsesProvider(config, true);
}

export function createResponsesProvider(
	config: OpenAIResponsesProviderConfig,
	supervised: boolean,
): InferenceProviderService {
	let cachedOpenAICtor: typeof OpenAI | undefined;
	let socket:
		| {
				readonly token: string;
				readonly session: ResponsesWebSocketSession;
				readonly scope: Scope.Closeable;
		  }
		| undefined;

	const socketSession = (
		token: Redacted.Redacted<string>,
		url: string,
		transport: ResponsesWebSocketTransport,
	) =>
		Effect.gen(function* () {
			if (socket && socket.token === Redacted.value(token) && socket.session.isOpen())
				return socket.session;
			if (socket) yield* Scope.close(socket.scope, Exit.void);
			socket = undefined;
			const scope = yield* Scope.make();
			const session = yield* createResponsesWebSocket({
				url,
				allowedOrigins: [new URL(url).origin],
				accessToken: token,
				...(transport.createSocket ? { createSocket: transport.createSocket } : {}),
			}).pipe(
				Scope.provide(scope),
				Effect.onError(() => Scope.close(scope, Exit.void)),
			);
			socket = { token: Redacted.value(token), session, scope };
			return session;
		});

	const loadOpenAISdk = (): Effect.Effect<typeof OpenAI, InferenceProviderError> => {
		if (cachedOpenAICtor) return Effect.succeed(cachedOpenAICtor);
		return Effect.tryPromise({
			try: async () => {
				// invariant(S4): dynamically import openai strictly on first turn so cold module evaluation loads zero vendor SDK bytes
				const mod = await import("openai");
				cachedOpenAICtor = mod.default;
				return mod.default;
			},
			catch: (error) =>
				new InferenceConfigError({
					code: "invalid_config",
					message:
						error instanceof Error
							? `Failed to load openai SDK: ${error.message}`
							: "Failed to load openai SDK",
				}),
		});
	};

	const acquireGrant = (
		request: InferenceRequest,
	): Effect.Effect<TokenGrant, InferenceProviderError> => {
		if (config.getGrant) {
			return config.getGrant(request);
		}
		if (config.credentials && config.binding) {
			return config.credentials.token({
				binding: config.binding,
				...(request.purpose !== undefined ? { purpose: request.purpose } : {}),
			});
		}
		return Effect.fail(
			new InferenceConfigError({
				code: "invalid_config",
				message: "OpenAIResponsesLive requires credentials + binding or getGrant",
			}),
		);
	};

	const stream = (
		request: InferenceRequest,
	): Stream.Stream<InferenceStreamEvent, InferenceProviderError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const clock = config.clock ?? (yield* Clock.Clock);
				const nowMs = yield* clock.currentTimeMillis;
				if (
					!(supervised && config.baseURL === undefined) &&
					!isLoopbackInferenceEndpoint(config.baseURL)
				)
					return yield* new InferenceConfigError({
						code: "invalid_config",
						message: "An injected inference source requires an explicit loopback endpoint.",
					});
				const grant = yield* acquireGrant(request);
				if (!isSubscriptionToken(Redacted.value(grant.accessToken)))
					return yield* new CredentialError({
						code: "invalid_grant",
						message: "Invalid subscription access token.",
					});
				const OpenAICtor = yield* loadOpenAISdk();

				const baseURL = (config.baseURL ?? OPENAI_API_RESOURCE).replace(/\/+$/u, "");
				const qualified = config.catalogue
					? yield* config.catalogue.capabilitiesForModel(request.model, grant.profileId).pipe(
							Effect.mapError(
								() =>
									new InferenceRetryDeferred({
										reason: "transient_http",
										retryAfterMs: 1_000,
										message: "Unable to read model capability observations",
										partialDiscarded: false,
										retryOwner: "runner",
									}),
							),
						)
					: undefined;
				const caps: Partial<ModelCapabilities> = {
					...qualified,
					...(typeof config.capabilities === "function"
						? config.capabilities()
						: config.capabilities),
					...request.capabilities,
				};

				const search = config.hostedSearch
					? yield* prepareHostedSearch(
							config.hostedSearch,
							request,
							qualified?.hostedTools === "yes" && caps.hostedTools === "yes",
						)
					: undefined;
				const outgoing = search ? withHostedSearch(request) : request;
				const socketTransport = config.webSocket;
				const socketFrames =
					socketTransport && caps.webSocket === "yes"
						? yield* Effect.gen(function* () {
								const viaSocket = yield* finalizeOpenAIResponsesRequest(outgoing, {
									transport: "websocket",
									capabilities: caps,
								});
								const session = yield* socketSession(
									grant.accessToken,
									defaultResponsesWebSocketUrl(baseURL),
									socketTransport,
								);
								const input = Array.isArray(viaSocket.payload.input) ? viaSocket.payload.input : [];
								const turn = yield* session.sendTurn({
									streamId: request.sessionId ?? "main",
									fullTranscript: request.previousResponseId === undefined,
									prefixEpoch: request.prefixEpoch ?? 0,
									...(request.previousResponseId !== undefined
										? { previousResponseId: request.previousResponseId }
										: {}),
									body: viaSocket.payload,
									input,
									...(request.signal ? { signal: request.signal } : {}),
								});
								const frames = turn.stream.pipe(
									Stream.map(
										(event): SseFrame => ({
											event: typeof event.type === "string" ? event.type : "message",
											data: JSON.stringify(event),
										}),
									),
									Stream.mapError(
										(error) =>
											new InferenceRetryDeferred({
												reason: "websocket_fallback",
												retryAfterMs: 0,
												message: error.message,
												partialDiscarded: true,
												retryOwner: "runner",
											}),
									),
								);
								return { frames, requestFrame: requestFrame(viaSocket) };
							}).pipe(
								Effect.map(Option.some),
								Effect.catch((error) =>
									error instanceof TransportError && shouldFallbackToHttp(error)
										? Effect.succeedNone
										: Effect.fail(error),
								),
							)
						: Option.none();
				if (Option.isSome(socketFrames))
					return observeOpenAIResponsesStream(socketFrames.value.frames, {
						requestFrame: socketFrames.value.requestFrame,
						...(search ? { search } : {}),
						ttl12h: false,
						model: request.model,
						provider: "openai",
						profileId: grant.profileId,
						nowMs,
					});

				const finalized = yield* finalizeOpenAIResponsesRequest(outgoing, {
					transport: "http",
					capabilities: caps,
				});

				const guardedConfig: HudsonGuardedFetchConfig = {
					...(config.baseFetch ? { baseFetch: config.baseFetch } : {}),
					allowedOrigins: [new URL(baseURL).origin],
					capabilities: caps,
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					headerTimeoutMs: config.headerTimeoutMs ?? HEADER_TIMEOUT_MS,
					eventIdleTimeoutMs: config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					clock,
				};
				const guardedFetch = createHudsonGuardedFetch(guardedConfig);

				const sdkClient = new OpenAICtor({
					apiKey: Redacted.value(grant.accessToken),
					baseURL,
					fetch: guardedFetch,
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					maxRetries: 0,
				});
				config.onSdkClientCreated?.(sdkClient);

				const endpoint = `${baseURL}${OPENAI_RESPONSES_PATH}`;
				const headers = new Headers({
					authorization: `Bearer ${Redacted.value(grant.accessToken)}`,
					"content-type": "application/json",
					accept: "text/event-stream",
					"x-client-request-id": request.requestId,
					...(request.sessionId ? { session_id: request.sessionId } : {}),
				});

				const response = yield* Effect.mapError(
					guardedFetch.send(endpoint, {
						method: "POST",
						headers,
						body: finalized.serializedBytes,
						...(request.signal ? { signal: request.signal } : {}),
					}),
					(err) =>
						classifyProviderFailure({
							error: err,
							nowMs,
							profileId: grant.profileId,
							partialDiscarded: false,
						}),
				);

				const nestedRetention = finalized.payload.prompt_cache_options;
				const ttl12h =
					finalized.payload.prompt_cache_retention === "12h" ||
					(isPlainRecord(nestedRetention) && nestedRetention.ttl === "12h");
				if (!response.ok) {
					const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
					const errorText = yield* Effect.promise(() =>
						response.text().catch(() => `HTTP ${String(response.status)}`),
					);
					return yield* Effect.fail(
						classifyProviderFailure({
							status: response.status,
							ttl12h,
							body: errorText,
							...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
							nowMs,
							profileId: grant.profileId,
							partialDiscarded: false,
						}),
					);
				}

				if (!response.body) {
					return yield* Effect.fail(
						new InferenceRetryDeferred({
							reason: "stream_lost",
							retryAfterMs: 1_000,
							message: "OpenAI Responses endpoint returned an empty response body",
							partialDiscarded: false,
							retryOwner: "runner",
						}),
					);
				}

				const sseFrames = parseSseStream(response.body, {
					idleTimeoutMs: config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					...(request.signal ? { signal: request.signal } : {}),
				});

				return observeOpenAIResponsesStream(sseFrames, {
					requestFrame: requestFrame(finalized),
					...(search ? { search } : {}),
					ttl12h,
					model: request.model,
					provider: "openai",
					profileId: grant.profileId,
					nowMs,
				});
			}),
		);

	return {
		provider: "openai",
		stream,
		complete: (request) => collectCompleteFromStream(stream(request)),
	};
}

export function OpenAIResponsesLive(
	config: OpenAIResponsesProviderConfig,
): Layer.Layer<InferenceProvider> {
	return Layer.effect(
		InferenceProvider,
		Effect.map(Clock.Clock, (clock) =>
			makeOpenAIResponsesProvider({
				...config,
				clock: config.clock ?? clock,
			}),
		),
	);
}
