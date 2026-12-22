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
import {
	InferenceDialectRegistry,
	InferenceDialectRegistryLive,
	resolveDefaultDialect,
} from "../dialect-registry.ts";
import { guardReasoningBurst, guardRepetition } from "../guards.ts";
import { type LeftOutMemo, recordLeftOutMemo } from "../prompt-cache.ts";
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
	InferenceFailure,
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
	type InferenceSearchSource,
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

const OPENAI_PUA_RE = /[\uE200-\uE202]/gu;
const OPENAI_PUA_START = "\uE200";
const OPENAI_PUA_END = "\uE201";
const OPENAI_PUA_SEP = "\uE202";
const MAX_PUA_SPAN_CHARS = 8_192;

function createOpenAIPuaFilter() {
	let spanBuffer = "";
	let inSpan = false;

	const finalizeUnclosed = (buf: string): string => buf.replace(OPENAI_PUA_RE, "");

	const push = (chunk: string): string => {
		let out = "";
		for (let i = 0; i < chunk.length; i++) {
			const ch = chunk[i] ?? "";
			if (!inSpan) {
				if (ch === OPENAI_PUA_START) {
					inSpan = true;
					spanBuffer = ch;
				} else if (ch !== OPENAI_PUA_END && ch !== OPENAI_PUA_SEP) {
					out += ch;
				}
				continue;
			}
			spanBuffer += ch;
			if (ch === OPENAI_PUA_END) {
				if (!spanBuffer.includes(OPENAI_PUA_SEP)) {
					out += finalizeUnclosed(spanBuffer);
				}
				spanBuffer = "";
				inSpan = false;
			} else if (ch === OPENAI_PUA_START) {
				out += finalizeUnclosed(spanBuffer.slice(0, -1));
				spanBuffer = ch;
			} else if (spanBuffer.length > MAX_PUA_SPAN_CHARS) {
				out += finalizeUnclosed(spanBuffer);
				spanBuffer = "";
				inSpan = false;
			}
		}
		return out;
	};

	const flush = (): string => {
		if (!inSpan) return "";
		const remaining = spanBuffer.includes(OPENAI_PUA_SEP) ? "" : finalizeUnclosed(spanBuffer);
		spanBuffer = "";
		inSpan = false;
		return remaining;
	};

	return { push, flush };
}

function stripOpenAIPuaComplete(text: string): string {
	const filter = createOpenAIPuaFilter();
	return filter.push(text) + filter.flush();
}

function collectSourcesFromAnnotation(raw: unknown, out: Map<string, InferenceSearchSource>): void {
	if (!isPlainRecord(raw)) return;
	if (raw.type === "url_citation" && typeof raw.url === "string" && raw.url.length > 0) {
		out.set(raw.url, {
			url: raw.url,
			...(typeof raw.title === "string" ? { title: raw.title } : {}),
			...(typeof raw.start_index === "number" ? { startIndex: raw.start_index } : {}),
			...(typeof raw.end_index === "number" ? { endIndex: raw.end_index } : {}),
		});
	}
}

function collectSourcesFromItem(item: unknown, out: Map<string, InferenceSearchSource>): void {
	if (!isPlainRecord(item)) return;
	if (
		item.type === "web_search_call" &&
		isPlainRecord(item.action) &&
		Array.isArray(item.action.sources)
	) {
		for (const src of item.action.sources) {
			if (!isPlainRecord(src) || typeof src.url !== "string" || src.url.length === 0) continue;
			out.set(src.url, {
				url: src.url,
				...(typeof src.title === "string" ? { title: src.title } : {}),
				...(typeof src.snippet === "string" ? { snippet: src.snippet } : {}),
			});
		}
	}
	if (Array.isArray(item.content)) {
		for (const part of item.content) {
			if (isPlainRecord(part) && Array.isArray(part.annotations)) {
				for (const ann of part.annotations) collectSourcesFromAnnotation(ann, out);
			}
		}
	}
}

function observeOpenAISourcesAndWrap(
	frames: Stream.Stream<SseFrame, InferenceProviderError>,
	observeFn: (
		frames: Stream.Stream<SseFrame, InferenceProviderError>,
	) => Stream.Stream<InferenceStreamEvent, InferenceProviderError>,
	appliedLeftOut: LeftOutMemo | undefined,
): Stream.Stream<InferenceStreamEvent, InferenceProviderError> {
	const sources = new Map<string, InferenceSearchSource>();
	const inspected = frames.pipe(
		Stream.tap((frame) =>
			Effect.sync(() => {
				try {
					const parsed: unknown = JSON.parse(frame.data);
					if (!isPlainRecord(parsed)) return;
					if (parsed.type === "response.output_text.annotation.added") {
						collectSourcesFromAnnotation(parsed.annotation, sources);
					} else if (
						parsed.type === "response.output_item.added" ||
						parsed.type === "response.output_item.done"
					) {
						collectSourcesFromItem(parsed.item, sources);
					} else if (
						(parsed.type === "response.completed" || parsed.type === "response.incomplete") &&
						isPlainRecord(parsed.response) &&
						Array.isArray(parsed.response.output)
					) {
						for (const item of parsed.response.output) collectSourcesFromItem(item, sources);
					}
				} catch {}
			}),
		),
	);
	const puaFilter = createOpenAIPuaFilter();
	return observeFn(inspected).pipe(
		Stream.flatMap((event) => {
			if (event._tag === "TextDelta") {
				const cleaned = puaFilter.push(event.delta);
				if (cleaned.length === 0) return Stream.empty;
				return Stream.succeed<InferenceStreamEvent>({ ...event, delta: cleaned });
			}
			if (event._tag === "ResponseCompleted") {
				const tail = puaFilter.flush();
				const out: InferenceStreamEvent[] = [];
				if (tail.length > 0) {
					out.push({ _tag: "TextDelta", delta: tail, outputIndex: 0 });
				}
				const collected = sources.size > 0 ? [...sources.values()] : undefined;
				out.push({
					...event,
					response: {
						...event.response,
						text: stripOpenAIPuaComplete(event.response.text),
						...(collected ? { sources: collected } : {}),
						...(appliedLeftOut ? { leftOut: appliedLeftOut } : {}),
					},
				});
				return Stream.fromIterable(out);
			}
			return Stream.succeed(event);
		}),
	);
}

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
				const baseURL = (config.baseURL ?? OPENAI_API_RESOURCE).replace(/\/+$/u, "");
				const qualified = config.catalogue
					? yield* config.catalogue.capabilitiesForModel(request.model, grant.profileId).pipe(
							Effect.mapError(
								() =>
									new InferenceFailure({
										code: "provider_error",
										message: "Unable to read model capability observations",
										fatal: false,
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
				const registryOpt = yield* Effect.serviceOption(InferenceDialectRegistry);
				const resolvedDialect = Option.isSome(registryOpt)
					? yield* registryOpt.value.get(outgoing.dialect ?? "openai", baseURL)
					: resolveDefaultDialect(outgoing.dialect ?? "openai", baseURL);
				const socketTransport = config.webSocket;
				const socketFrames =
					socketTransport && caps.webSocket === "yes"
						? yield* Effect.gen(function* () {
								const viaSocket = yield* finalizeOpenAIResponsesRequest(outgoing, {
									transport: "websocket",
									capabilities: caps,
									dialect: resolvedDialect,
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
					return observeOpenAISourcesAndWrap(
						socketFrames.value.frames,
						(frames) =>
							observeOpenAIResponsesStream(frames, {
								requestFrame: socketFrames.value.requestFrame,
								...(search ? { search } : {}),
								ttl12h: false,
								model: request.model,
								provider: "openai",
								profileId: grant.profileId,
								nowMs,
							}),
						outgoing.leftOut,
					).pipe(guardRepetition(), guardReasoningBurst({ clock }));

				const hasImages = outgoing.messages.some(
					(m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
				);
				const guardedConfig: HudsonGuardedFetchConfig = {
					...(config.baseFetch ? { baseFetch: config.baseFetch } : {}),
					allowedOrigins: [new URL(baseURL).origin],
					capabilities: caps,
					...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
					headerTimeoutMs: config.headerTimeoutMs ?? HEADER_TIMEOUT_MS,
					eventIdleTimeoutMs: config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS,
					...(hasImages ? { meteredUpload: true } : {}),
					clock,
				};
				const guardedFetch = createHudsonGuardedFetch(guardedConfig);

				if (config.onSdkClientCreated) {
					const OpenAICtor = yield* loadOpenAISdk();
					const sdkClient = new OpenAICtor({
						apiKey: Redacted.value(grant.accessToken),
						baseURL,
						fetch: guardedFetch,
						...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
						maxRetries: 0,
					});
					config.onSdkClientCreated(sdkClient);
				}

				const endpoint = `${baseURL}${OPENAI_RESPONSES_PATH}`;
				const threadIdHeader = request.sessionId
					? request.sessionId.split(":")[0] || request.sessionId
					: undefined;

				const sendOpenAIWithLeftOut = (
					activeRequest: InferenceRequest,
					leftOutRetried: boolean,
				): Effect.Effect<
					{
						readonly response: Response;
						readonly finalized: Awaited<
							ReturnType<typeof finalizeOpenAIResponsesRequest>
						> extends Effect.Effect<infer A, infer _E>
							? A
							: never;
						readonly ttl12h: boolean;
						readonly appliedLeftOut: LeftOutMemo | undefined;
					},
					InferenceProviderError
				> =>
					Effect.gen(function* () {
						const finalized = yield* finalizeOpenAIResponsesRequest(activeRequest, {
							transport: "http",
							capabilities: caps,
							dialect: resolvedDialect,
						});
						const headers = new Headers({
							authorization: `Bearer ${Redacted.value(grant.accessToken)}`,
							"content-type": "application/json",
							accept: "text/event-stream",
							"x-client-request-id": activeRequest.requestId,
							...(activeRequest.sessionId ? { "session-id": activeRequest.sessionId } : {}),
							...(threadIdHeader ? { "thread-id": threadIdHeader } : {}),
						});
						const sendResult = yield* guardedFetch
							.send(endpoint, {
								method: "POST",
								headers,
								body: finalized.serializedBytes,
								...(activeRequest.signal ? { signal: activeRequest.signal } : {}),
							})
							.pipe(Effect.result);

						if (sendResult._tag === "Failure") {
							const err = sendResult.failure;
							if (!leftOutRetried && hasImages && err.uploadUnfinished) {
								const memo = recordLeftOutMemo(activeRequest.messages, "image_upload_stalled");
								if (memo) {
									return yield* sendOpenAIWithLeftOut({ ...activeRequest, leftOut: memo }, true);
								}
							}
							return yield* Effect.fail(
								classifyProviderFailure({
									error: err,
									nowMs,
									profileId: grant.profileId,
									partialDiscarded: false,
								}),
							);
						}

						const response = sendResult.success;
						const nestedRetention = finalized.payload.prompt_cache_options;
						const ttl12h =
							finalized.payload.prompt_cache_retention === "12h" ||
							(isPlainRecord(nestedRetention) && nestedRetention.ttl === "12h");

						if (!response.ok) {
							const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
							const errorText = yield* Effect.promise(() =>
								response.text().catch(() => `HTTP ${String(response.status)}`),
							);
							if (
								!leftOutRetried &&
								hasImages &&
								(response.status === 400 || response.status === 413 || response.status === 422) &&
								/(?:image|vision|too\s+many\s+images|invalid_image)/iu.test(errorText)
							) {
								const memo = recordLeftOutMemo(activeRequest.messages, "image_exceeded");
								if (memo) {
									return yield* sendOpenAIWithLeftOut({ ...activeRequest, leftOut: memo }, true);
								}
							}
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
						return { response, finalized, ttl12h, appliedLeftOut: activeRequest.leftOut };
					});

				const { response, finalized, ttl12h, appliedLeftOut } = yield* sendOpenAIWithLeftOut(
					outgoing,
					false,
				);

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

				return observeOpenAISourcesAndWrap(
					sseFrames,
					(frames) =>
						observeOpenAIResponsesStream(frames, {
							requestFrame: requestFrame(finalized),
							...(search ? { search } : {}),
							ttl12h,
							model: request.model,
							provider: "openai",
							profileId: grant.profileId,
							nowMs,
						}),
					appliedLeftOut,
				).pipe(guardRepetition(), guardReasoningBurst({ clock }));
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
	).pipe(Layer.provide(InferenceDialectRegistryLive));
}
