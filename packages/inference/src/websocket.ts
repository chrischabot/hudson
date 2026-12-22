import { sha256Hex } from "@hudson/protocol/canonical";
import { awaitAbortSignal } from "@hudson/shared/timing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { isPlainRecord, textEncoder } from "./providers/common.ts";
import { createWebSocketUploadError } from "./transport.ts";
import {
	EVENT_IDLE_TIMEOUT_MS,
	type ModelCapabilities,
	OPENAI_API_RESOURCE,
	OPENAI_RESPONSES_PATH,
	TransportError,
} from "./types.ts";
import {
	continuationInput,
	type OutputStamp,
	outputStamp,
	responseFrame,
} from "./websocket-input.ts";

const RESPONSES_WEBSOCKET_BETA = "responses_websockets=2026-02-06";
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
export const WS_READY_STATE_OPEN = 1;

export type WebSocketEventType = "open" | "message" | "error" | "close";

export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: WebSocketEventType, listener: (event: unknown) => void): void;
	removeEventListener(type: WebSocketEventType, listener: (event: unknown) => void): void;
}

type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocketLike;

export interface ResponsesWebSocketTransport {
	readonly createSocket?: WebSocketFactory;
}

interface WebSocketContinuationRecord {
	readonly socket: WebSocketLike;
	readonly streamId: string;
	readonly prefixEpoch: number;
	readonly responseId: string;
	readonly prefixDigest: string;
	readonly itemCount: number;
	readonly output?: OutputStamp | undefined;
}

interface WebSocketContinuationCandidate {
	readonly socket: WebSocketLike | undefined;
	readonly streamId: string;
	readonly prefixEpoch: number;
	readonly previousResponseId?: string;
	readonly priorPrefixDigest: string;
	readonly itemCount: number;
}

interface WebSocketFallbackSignal {
	readonly streamId: string;
	readonly partialEmitted: boolean;
	readonly reason: "websocket_closed" | "websocket_error" | "websocket_prefix_mismatch";
	readonly message: string;
}

interface ResponsesWebSocketConfig {
	readonly url?: string;
	readonly allowedOrigins?: readonly string[];
	readonly accessToken: Redacted.Redacted<string>;
	readonly sessionId?: string;
	readonly requestId?: string;
	readonly userAgent?: string;
	readonly capabilities?: Partial<ModelCapabilities> | (() => Partial<ModelCapabilities>);
	readonly connectTimeoutMs?: number;
	readonly idleTimeoutMs?: number;
	readonly createSocket?: WebSocketFactory;
	readonly onEvent?: (event: Record<string, unknown>) => void;
	readonly onHttpFallback?: (signal: WebSocketFallbackSignal) => void;
}

interface WebSocketTurnRequest {
	readonly fullTranscript?: boolean;
	readonly streamId?: string;
	readonly prefixEpoch: number;
	readonly previousResponseId?: string;
	readonly body: Record<string, unknown>;
	readonly input: readonly unknown[];
	readonly signal?: AbortSignal;
}

interface WebSocketTurnHandle {
	readonly stream: Stream.Stream<Record<string, unknown>, TransportError>;
	readonly continued: boolean;
	readonly streamId: string;
	readonly prefixEpoch: number;
	readonly priorPrefixDigest: string;
}

interface ActiveWebSocketTurnIdentity {
	readonly socket: WebSocketLike;
	readonly streamId: string;
	readonly responseId: string;
	readonly prefixEpoch: number;
}

type WebSocketSteerRefusalReason =
	| "capability_disabled"
	| "socket_not_open"
	| "no_active_turn"
	| "identity_mismatch"
	| "invalid_input";

type WebSocketSteerResult =
	| {
			readonly ok: true;
			readonly responseId: string;
			readonly streamId: string;
			readonly prefixEpoch: number;
	  }
	| {
			readonly ok: false;
			readonly reason: WebSocketSteerRefusalReason;
			readonly message: string;
	  };

interface SteerActiveInferenceRequest {
	readonly session: ResponsesWebSocketSession;
	readonly capabilities: Partial<ModelCapabilities>;
	readonly streamId?: string;
	readonly responseId: string;
	readonly prefixEpoch: number;
	readonly socket?: WebSocketLike;
	readonly input: readonly unknown[];
	readonly signal?: AbortSignal;
}

export interface ResponsesWebSocketSession {
	readonly url: string;
	readonly isOpen: () => boolean;
	readonly currentSocket: () => WebSocketLike | undefined;
	readonly sendTurn: (
		request: WebSocketTurnRequest,
	) => Effect.Effect<WebSocketTurnHandle, TransportError>;
	readonly activeTurn: (streamId?: string) => ActiveWebSocketTurnIdentity | undefined;
	readonly continuationState: (streamId?: string) => WebSocketContinuationRecord | undefined;
	readonly resetContinuation: (streamId?: string) => void;
	readonly httpFallbackTriggered: () => boolean;
	readonly close: () => Effect.Effect<void>;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function defaultResponsesWebSocketUrl(base: string = OPENAI_API_RESOURCE): string {
	return `${base.replace(/^http/u, "ws")}${OPENAI_RESPONSES_PATH}`;
}

function normalizeWsOrigins(origins: readonly string[] | undefined): ReadonlySet<string> {
	if (!origins || origins.length === 0)
		return new Set([new URL(defaultResponsesWebSocketUrl()).origin]);
	const out = new Set<string>();
	for (const origin of origins) {
		try {
			out.add(new URL(origin).origin);
		} catch {}
	}
	return out;
}

export function computePrefixDigest(items: readonly unknown[]): string {
	return sha256Hex(textEncoder.encode(JSON.stringify(items)));
}

export function verifyContinuationEligibility(
	prior: WebSocketContinuationRecord | undefined,
	candidate: WebSocketContinuationCandidate,
): Effect.Effect<WebSocketContinuationRecord, TransportError> {
	if (!prior) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: "No established WebSocket continuation exists for this stream",
			}),
		);
	}
	if (!candidate.socket || candidate.socket.readyState !== WS_READY_STATE_OPEN) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: "WebSocket continuation requires an open socket",
			}),
		);
	}
	if (prior.socket !== candidate.socket) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: "WebSocket continuation requires the exact same open socket",
			}),
		);
	}
	if (prior.streamId !== candidate.streamId) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: `WebSocket continuation stream mismatch: expected ${prior.streamId}, got ${candidate.streamId}`,
			}),
		);
	}
	if (prior.prefixEpoch !== candidate.prefixEpoch) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: `WebSocket continuation prefixEpoch mismatch: expected ${String(prior.prefixEpoch)}, got ${String(candidate.prefixEpoch)}`,
			}),
		);
	}
	if (
		candidate.previousResponseId !== undefined &&
		candidate.previousResponseId !== prior.responseId
	) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message:
					"WebSocket continuation previous_response_id does not match prior response on this socket",
			}),
		);
	}
	if (candidate.itemCount <= prior.itemCount) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: "WebSocket continuation requires strictly extending prior input items",
			}),
		);
	}
	if (prior.prefixDigest !== candidate.priorPrefixDigest) {
		return Effect.fail(
			new TransportError({
				code: "websocket_prefix_mismatch",
				message: "WebSocket continuation prior prefix SHA-256 digest mismatch",
			}),
		);
	}
	return Effect.succeed(prior);
}

export function shouldFallbackToHttp(error: unknown): boolean {
	if (!(error instanceof TransportError)) return false;
	return (
		error.code === "websocket_prefix_mismatch" ||
		error.code === "websocket_closed" ||
		error.code === "network_error"
	);
}

function defaultSocketFactory(url: string, headers: Record<string, string>): WebSocketLike {
	const Ctor = WebSocket as new (
		target: string,
		options?: { readonly headers?: Record<string, string> },
	) => WebSocketLike;
	return new Ctor(url, { headers });
}

function decodeMessageEvent(rawEvent: unknown): Record<string, unknown> | undefined {
	if (!isPlainRecord(rawEvent)) return undefined;
	const data = rawEvent.data;
	let text: string | undefined;
	if (typeof data === "string") {
		text = data;
	} else if (data instanceof ArrayBuffer) {
		text = textDecoder.decode(new Uint8Array(data));
	} else if (ArrayBuffer.isView(data)) {
		text = textDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	if (!text) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		return isPlainRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function extractEventStreamId(event: Record<string, unknown>): string | undefined {
	if (typeof event.stream_id === "string" && event.stream_id.length > 0) {
		return event.stream_id;
	}
	if (isPlainRecord(event.response) && typeof event.response.stream_id === "string") {
		return event.response.stream_id;
	}
	return undefined;
}

interface InternalActiveTurn {
	readonly socket: WebSocketLike;
	readonly streamId: string;
	readonly prefixEpoch: number;
	readonly fullInputDigest: string;
	readonly fullItemCount: number;
	readonly finishedItems: unknown[];
	responseId: string | undefined;
	emittedAny: boolean;
	settled: boolean;
	readonly push: (event: Record<string, unknown>) => void;
	readonly complete: () => void;
	readonly fail: (error: TransportError) => void;
}

export function createResponsesWebSocket(
	config: ResponsesWebSocketConfig,
): Effect.Effect<ResponsesWebSocketSession, TransportError, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const endpoint = config.url ?? defaultResponsesWebSocketUrl();
		const allowedOrigins = normalizeWsOrigins(config.allowedOrigins);
		const connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
		const idleTimeoutMs = config.idleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS;
		const socketFactory = config.createSocket ?? defaultSocketFactory;

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(endpoint);
		} catch {
			return yield* Effect.fail(
				new TransportError({
					code: "origin_forbidden",
					message: `Malformed WebSocket URL: ${endpoint}`,
				}),
			);
		}
		if (
			(parsedUrl.protocol !== "wss:" && parsedUrl.protocol !== "ws:") ||
			!allowedOrigins.has(parsedUrl.origin)
		) {
			return yield* Effect.fail(
				new TransportError({
					code: "origin_forbidden",
					message: `WebSocket origin ${parsedUrl.origin} is not in allowed origins`,
				}),
			);
		}

		let socket: WebSocketLike | undefined;
		let closed = false;
		let fallbackTriggered = false;
		let idleFiber: Fiber.Fiber<void, never> | undefined;
		const continuations = new Map<string, WebSocketContinuationRecord>();
		const activeTurns = new Map<string, InternalActiveTurn>();

		const clearIdleTimer = () => {
			if (idleFiber) {
				const f = idleFiber;
				idleFiber = undefined;
				Effect.runFork(Fiber.interrupt(f));
			}
		};

		const dropSocket = (
			reason: "websocket_closed" | "websocket_error",
			message: string,
			notifyFallback: boolean,
		) => {
			clearIdleTimer();
			const previous = socket;
			socket = undefined;
			continuations.clear();
			const pending = [...activeTurns.values()];
			activeTurns.clear();
			for (const turn of pending) {
				if (notifyFallback) {
					fallbackTriggered = true;
					config.onHttpFallback?.({
						streamId: turn.streamId,
						partialEmitted: turn.emittedAny,
						reason,
						message,
					});
				}
				turn.fail(
					new TransportError({
						code: "websocket_closed",
						message,
					}),
				);
			}
			if (previous) {
				try {
					previous.close(1000, "session_closed");
				} catch {}
			}
		};

		const armIdleTimer = () => {
			clearIdleTimer();
			if (
				closed ||
				!socket ||
				activeTurns.size > 0 ||
				!Number.isFinite(idleTimeoutMs) ||
				idleTimeoutMs <= 0
			) {
				return;
			}
			const effect = Effect.flatMap(clock.sleep(Duration.millis(idleTimeoutMs)), () =>
				Effect.sync(() => {
					idleFiber = undefined;
					if (!closed && activeTurns.size === 0 && socket) {
						dropSocket("websocket_closed", "WebSocket closed after idle timeout", false);
					}
				}),
			);
			idleFiber = Effect.runFork(Effect.provideService(effect, Clock.Clock, clock));
		};

		const resolveTurn = (event: Record<string, unknown>): InternalActiveTurn | undefined => {
			const explicit = extractEventStreamId(event);
			if (explicit) return activeTurns.get(explicit);
			if (activeTurns.size === 1) {
				return activeTurns.values().next().value;
			}
			return activeTurns.get("main");
		};

		const onMessage = (rawEvent: unknown) => {
			const event = decodeMessageEvent(rawEvent);
			if (!event) return;
			config.onEvent?.(event);
			const turn = resolveTurn(event);
			if (!turn || turn.settled) return;
			if (event.type === "response.output_item.done") turn.finishedItems.push(event.item);

			if (
				(event.type === "response.created" || event.type === "response.in_progress") &&
				isPlainRecord(event.response) &&
				typeof event.response.id === "string" &&
				event.response.id.length > 0
			) {
				turn.responseId = event.response.id;
			}

			turn.emittedAny = true;
			turn.push(event);

			if (
				event.type === "response.completed" ||
				event.type === "response.failed" ||
				event.type === "response.incomplete" ||
				event.type === "error"
			) {
				if (
					event.type === "response.completed" &&
					isPlainRecord(event.response) &&
					typeof event.response.id === "string" &&
					event.response.id.length > 0
				) {
					turn.responseId = event.response.id;
					if (socket === turn.socket && socket.readyState === WS_READY_STATE_OPEN) {
						continuations.set(turn.streamId, {
							socket: turn.socket,
							streamId: turn.streamId,
							prefixEpoch: turn.prefixEpoch,
							responseId: event.response.id,
							prefixDigest: turn.fullInputDigest,
							itemCount: turn.fullItemCount,
							output: outputStamp(event.response.output, turn.finishedItems),
						});
					}
				}
				activeTurns.delete(turn.streamId);
				turn.complete();
				armIdleTimer();
			}
		};

		const openSocket = (): Effect.Effect<WebSocketLike, TransportError> =>
			Effect.gen(function* () {
				const token = Redacted.value(config.accessToken);
				const headers: Record<string, string> = {
					authorization: `Bearer ${token}`,
					"openai-beta": RESPONSES_WEBSOCKET_BETA,
					...(config.sessionId ? { session_id: config.sessionId } : {}),
					...(config.requestId ? { "x-client-request-id": config.requestId } : {}),
					...(config.userAgent ? { "user-agent": config.userAgent } : {}),
				};
				const deferred = yield* Deferred.make<WebSocketLike, TransportError>();
				const ws = yield* Effect.try({
					try: () => socketFactory(parsedUrl.toString(), headers),
					catch: (error) =>
						new TransportError({
							code: "network_error",
							message: error instanceof Error ? error.message : "Failed to construct WebSocket",
						}),
				});

				const onOpen = () => {
					cleanupOpenListeners();
					socket = ws;
					ws.addEventListener("message", onMessage);
					ws.addEventListener("close", onSocketClose);
					ws.addEventListener("error", onSocketError);
					Deferred.doneUnsafe(deferred, Effect.succeed(ws));
				};

				const onOpenError = () => {
					cleanupOpenListeners();
					Deferred.doneUnsafe(
						deferred,
						Effect.fail(
							new TransportError({
								code: "network_error",
								message: "WebSocket handshake failed",
							}),
						),
					);
				};

				const onOpenClose = () => {
					cleanupOpenListeners();
					Deferred.doneUnsafe(
						deferred,
						Effect.fail(
							new TransportError({
								code: "websocket_closed",
								message: "WebSocket closed before handshake completed",
							}),
						),
					);
				};

				const onSocketClose = () => {
					ws.removeEventListener("message", onMessage);
					ws.removeEventListener("close", onSocketClose);
					ws.removeEventListener("error", onSocketError);
					if (socket === ws) {
						dropSocket("websocket_closed", "WebSocket disconnected mid-session", true);
					}
				};

				const onSocketError = () => {
					ws.removeEventListener("message", onMessage);
					ws.removeEventListener("close", onSocketClose);
					ws.removeEventListener("error", onSocketError);
					if (socket === ws) {
						dropSocket("websocket_error", "WebSocket transport error mid-session", true);
					}
				};

				const cleanupOpenListeners = () => {
					ws.removeEventListener("open", onOpen);
					ws.removeEventListener("error", onOpenError);
					ws.removeEventListener("close", onOpenClose);
				};

				if (ws.readyState === WS_READY_STATE_OPEN) {
					socket = ws;
					ws.addEventListener("message", onMessage);
					ws.addEventListener("close", onSocketClose);
					ws.addEventListener("error", onSocketError);
					return ws;
				}

				ws.addEventListener("open", onOpen);
				ws.addEventListener("error", onOpenError);
				ws.addEventListener("close", onOpenClose);

				const awaitOpen = Deferred.await(deferred);
				const timedOpen =
					Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
						? Effect.raceFirst(
								awaitOpen,
								Effect.flatMap(clock.sleep(Duration.millis(connectTimeoutMs)), () =>
									Effect.suspend(() => {
										cleanupOpenListeners();
										try {
											ws.close(1000, "connect_timeout");
										} catch {}
										return Effect.fail(
											new TransportError({
												code: "header_timeout",
												message: `WebSocket connect exceeded timeout of ${String(connectTimeoutMs)} ms`,
											}),
										);
									}),
								),
							)
						: awaitOpen;

				return yield* Effect.onInterrupt(timedOpen, () =>
					Effect.sync(() => {
						cleanupOpenListeners();
						try {
							ws.close(1000, "interrupted");
						} catch {}
					}),
				);
			});

		const session = yield* Effect.acquireRelease(
			Effect.map(openSocket(), () => {
				const sendTurn = (
					request: WebSocketTurnRequest,
				): Effect.Effect<WebSocketTurnHandle, TransportError> =>
					Effect.gen(function* () {
						if (request.signal?.aborted) {
							return yield* Effect.fail(
								new TransportError({
									code: "aborted",
									message: "WebSocket turn aborted before dispatch",
								}),
							);
						}
						if (closed || !socket || socket.readyState !== WS_READY_STATE_OPEN) {
							fallbackTriggered = true;
							const streamId = request.streamId ?? "main";
							config.onHttpFallback?.({
								streamId,
								partialEmitted: false,
								reason: "websocket_closed",
								message: "WebSocket is not open; caller must fall back to HTTP",
							});
							return yield* Effect.fail(
								new TransportError({
									code: "websocket_closed",
									message: "WebSocket session is closed",
								}),
							);
						}

						const activeSocket = socket;
						const streamId = request.streamId ?? "main";
						if (activeTurns.size > 0) {
							return yield* Effect.fail(
								new TransportError({
									code: "network_error",
									message: "WebSocket already has an active turn",
								}),
							);
						}

						const prior = continuations.get(streamId);
						let previousResponseIdToSend: string | undefined;
						let inputToSend: readonly unknown[] = request.input;
						const fullInputDigest = computePrefixDigest(request.input);

						if (request.previousResponseId !== undefined || prior !== undefined) {
							const priorPrefixDigest = computePrefixDigest(
								request.input.slice(0, prior?.itemCount ?? 0),
							);
							const verified = yield* Effect.tapError(
								verifyContinuationEligibility(prior, {
									socket: activeSocket,
									streamId,
									prefixEpoch: request.prefixEpoch,
									...(request.previousResponseId !== undefined
										? { previousResponseId: request.previousResponseId }
										: {}),
									priorPrefixDigest,
									itemCount: request.input.length,
								}).pipe(
									Effect.flatMap((previous) =>
										continuationInput(previous, request.input, request.fullTranscript === true),
									),
								),
								(err) =>
									Effect.sync(() => {
										fallbackTriggered = true;
										config.onHttpFallback?.({
											streamId,
											partialEmitted: false,
											reason: "websocket_prefix_mismatch",
											message: err.message,
										});
									}),
							);
							previousResponseIdToSend = verified.responseId;
							inputToSend = verified.input;
						}

						clearIdleTimer();
						const frame = responseFrame(request.body, inputToSend, previousResponseIdToSend);

						const stream = Stream.callback<Record<string, unknown>, TransportError>((queue) =>
							Effect.gen(function* () {
								const turn: InternalActiveTurn = {
									socket: activeSocket,
									streamId,
									prefixEpoch: request.prefixEpoch,
									fullInputDigest,
									fullItemCount: request.input.length,
									finishedItems: [],
									responseId: undefined,
									emittedAny: false,
									settled: false,
									push(event) {
										if (turn.settled) return;
										Queue.offerUnsafe(queue, event);
									},
									complete() {
										if (turn.settled) return;
										turn.settled = true;
										Queue.endUnsafe(queue);
									},
									fail(error) {
										if (turn.settled) return;
										turn.settled = true;
										Queue.failCauseUnsafe(queue, Cause.fail(error));
									},
								};

								if (activeTurns.size > 0 || socket !== activeSocket)
									return yield* new TransportError({
										code: "websocket_closed",
										message: "WebSocket is no longer available for this turn",
									});
								activeTurns.set(streamId, turn);

								const onAbort = () => {
									if (activeTurns.get(streamId) === turn) {
										activeTurns.delete(streamId);
										dropSocket("websocket_closed", "Turn cancelled", false);
									}
									turn.fail(
										new TransportError({
											code: "aborted",
											message: "WebSocket turn aborted by caller",
										}),
									);
									armIdleTimer();
								};

								if (request.signal) {
									if (request.signal.aborted) {
										onAbort();
										return;
									}
									request.signal.addEventListener("abort", onAbort, { once: true });
								}

								yield* Effect.addFinalizer(() =>
									Effect.sync(() => {
										request.signal?.removeEventListener("abort", onAbort);
										if (activeTurns.get(streamId) === turn) {
											activeTurns.delete(streamId);
											turn.settled = true;
											dropSocket("websocket_closed", "Turn interrupted", false);
										}
									}),
								);

								const frameJson = JSON.stringify(frame);
								yield* Effect.try({
									try: () => activeSocket.send(frameJson),
									catch: (error) => {
										activeTurns.delete(streamId);
										turn.settled = true;
										fallbackTriggered = true;
										const msg =
											error instanceof Error ? error.message : "Failed to send WebSocket frame";
										config.onHttpFallback?.({
											streamId,
											partialEmitted: false,
											reason: "websocket_closed",
											message: msg,
										});
										return createWebSocketUploadError(msg, frameJson.length);
									},
								});
							}),
						);

						return {
							stream,
							continued: previousResponseIdToSend !== undefined,
							streamId,
							prefixEpoch: request.prefixEpoch,
							priorPrefixDigest: fullInputDigest,
						};
					});

				const close = (): Effect.Effect<void> =>
					Effect.sync(() => {
						if (closed) return;
						closed = true;
						dropSocket("websocket_closed", "WebSocket session closed", false);
					});

				const sessionImpl: ResponsesWebSocketSession = {
					url: parsedUrl.toString(),
					isOpen: () =>
						!closed && socket !== undefined && socket.readyState === WS_READY_STATE_OPEN,
					currentSocket: () => socket,
					sendTurn,
					activeTurn: (streamId = "main") => {
						const turn = activeTurns.get(streamId);
						if (!turn?.responseId) return undefined;
						return {
							socket: turn.socket,
							streamId: turn.streamId,
							responseId: turn.responseId,
							prefixEpoch: turn.prefixEpoch,
						};
					},
					continuationState: (streamId = "main") => continuations.get(streamId),
					resetContinuation: (streamId) => {
						if (streamId === undefined) {
							continuations.clear();
						} else {
							continuations.delete(streamId);
						}
					},
					httpFallbackTriggered: () => fallbackTriggered,
					close,
				};
				return sessionImpl;
			}),
			(s) => s.close(),
		);

		armIdleTimer();
		return session;
	});
}

export function steerActiveInference(
	request: SteerActiveInferenceRequest,
): Effect.Effect<WebSocketSteerResult, TransportError> {
	return Effect.gen(function* () {
		if (request.signal?.aborted) {
			return yield* Effect.fail(
				new TransportError({
					code: "aborted",
					message: "WebSocket steer aborted before dispatch",
				}),
			);
		}
		if (request.capabilities.webSocketSteer !== "yes") {
			return {
				ok: false as const,
				reason: "capability_disabled" as const,
				message: "webSocketSteer capability is not enabled",
			};
		}
		if (
			!Array.isArray(request.input) ||
			request.input.length === 0 ||
			request.input.some((item) => isPlainRecord(item) && item.role === "system")
		) {
			return {
				ok: false as const,
				reason: "invalid_input" as const,
				message: "WebSocket steer requires non-empty input without system-role items",
			};
		}
		const socket = request.session.currentSocket();
		if (!request.session.isOpen() || !socket || socket.readyState !== WS_READY_STATE_OPEN) {
			return {
				ok: false as const,
				reason: "socket_not_open" as const,
				message: "WebSocket session is not open for steering",
			};
		}
		const streamId = request.streamId ?? "main";
		const active = request.session.activeTurn(streamId);
		if (!active) {
			return {
				ok: false as const,
				reason: "no_active_turn" as const,
				message: `No active turn with a responseId on stream ${streamId}`,
			};
		}
		if (
			active.socket !== socket ||
			(request.socket !== undefined && request.socket !== active.socket) ||
			active.responseId !== request.responseId ||
			active.prefixEpoch !== request.prefixEpoch
		) {
			return {
				ok: false as const,
				reason: "identity_mismatch" as const,
				message: "Active turn socket, responseId, or prefixEpoch does not match steer target",
			};
		}

		const steerFrame = {
			type: "response.steer" as const,
			response_id: active.responseId,
			stream_id: streamId,
			input: [...request.input],
		};

		const sendEffect = Effect.try({
			try: () => {
				socket.send(JSON.stringify(steerFrame));
				return {
					ok: true as const,
					responseId: active.responseId,
					streamId,
					prefixEpoch: active.prefixEpoch,
				};
			},
			catch: (error) =>
				new TransportError({
					code: "websocket_closed",
					message: error instanceof Error ? error.message : "Failed to transmit WebSocket steer",
				}),
		});

		if (!request.signal) {
			return yield* sendEffect;
		}
		return yield* Effect.raceFirst(
			sendEffect,
			Effect.mapError(
				awaitAbortSignal(request.signal),
				() =>
					new TransportError({
						code: "aborted",
						message: "WebSocket steer aborted",
					}),
			),
		);
	});
}
