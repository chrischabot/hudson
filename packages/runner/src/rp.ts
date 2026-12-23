import { createConnection, type Socket } from "node:net";
import {
	decodeEnvelope,
	type Envelope,
	ProtocolCodecError,
	type WireHeader,
} from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder, ProtocolFrameError } from "@hudson/protocol/frame";
import type { ThreadId } from "@hudson/protocol/ids";
import { RP1_WIRE_LIMITS, type WireLimits } from "@hudson/protocol/limits";
import {
	RP_PROTOCOL_VERSION,
	RpHello,
	RpHelloResult,
	RpProtocolError,
	type RpRunnerMode,
	type RpRunnerSummary,
	type RpSubscription,
	type RpWake,
	rpLimits,
} from "@hudson/protocol/rp";
import { awaitAbortSignal, computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import { readProcessIdentitySync } from "@hudson/store/fs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { RunnerError } from "./types.ts";

export const RP_CANCEL_METHOD = "$/cancel" as const;
export const DEFAULT_DISCONNECTED_EXIT_MS = 120_000;
const LOST_STOP_GRACE_MS = 1_000;

export const RUNNER_REDIAL_POLICY: RetryPolicy = Object.freeze({
	kind: "exponential",
	initialMs: 50,
	factor: 2,
	capMs: 1_000,
	jitter: "none",
	maxAttempts: 2_400,
});

const EMPTY_BODY: Uint8Array<ArrayBuffer> = new Uint8Array(0);
const decodeHello = Schema.decodeUnknownSync(RpHello);
const decodeHelloResult = Schema.decodeUnknownSync(RpHelloResult);

const SAMPLED_NOTIFICATIONS: ReadonlySet<string> = new Set([
	"runner.summary",
	"runner.heartbeat",
	"runner.wake",
]);

export class RpFaultError extends Data.TaggedError("RpFaultError")<{
	readonly code: number;
	readonly message: string;
	readonly data: WireHeader;
	readonly wire?: WireHeader;
}> {}

export function makeRpFault(
	code: number,
	message: string,
	data: WireHeader,
	wire?: WireHeader,
): RpFaultError {
	return new RpFaultError({
		code,
		message,
		data,
		wire: { ...wire, code, message, data },
	});
}

export function toRpFault(error: unknown): RpFaultError {
	if (error instanceof RpFaultError) return error;
	if (error instanceof RpProtocolError) {
		return makeRpFault(error.code, error.reason, {
			code: "protocol_error",
			...(error.detail !== undefined ? { detail: error.detail } : {}),
		});
	}
	if (error instanceof RunnerError) {
		return makeRpFault(-32000, error.message, { code: error.code });
	}
	if (error instanceof ProtocolFrameError) {
		return makeRpFault(-32600, error.message, { code: error.reason });
	}
	if (error instanceof ProtocolCodecError) {
		const isParse = error.reason === "invalid_json";
		return makeRpFault(isParse ? -32700 : -32600, error.message, {
			code: isParse ? "parse_error" : error.reason,
		});
	}
	const message = error instanceof Error ? error.message : String(error);
	return makeRpFault(-32000, message, { code: "internal" });
}

export interface FramedDuplexPort {
	readonly send: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<void, RpFaultError>;
	readonly incoming: Stream.Stream<Uint8Array<ArrayBuffer>, RpFaultError>;
	readonly close: Effect.Effect<void>;
	readonly verifyPeer?: (
		check: (socket: Socket) => Effect.Effect<boolean, RpFaultError>,
	) => Effect.Effect<boolean, RpFaultError>;
}

export interface RpReply {
	readonly result: unknown;
	readonly body?: Uint8Array<ArrayBuffer>;
	readonly bodyField?: string;
	readonly afterReply?: Effect.Effect<void>;
	readonly release?: Effect.Effect<void>;
}

export type RunnerRequestHandler = (
	method: string,
	params: unknown,
	frame: Envelope,
	requestId: number | undefined,
) => Effect.Effect<RpReply, RpFaultError | RunnerError>;

export interface RunnerCallOptions {
	readonly body?: Uint8Array<ArrayBuffer>;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

export interface RunnerLinkHandle {
	readonly call: (
		method: string,
		params: WireHeader,
		options?: RunnerCallOptions,
	) => Effect.Effect<Envelope, RpFaultError>;
	readonly notify: (
		method: string,
		params: WireHeader,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<void, RpFaultError>;
	readonly cancelOutbound: (requestId: number) => Effect.Effect<void>;
	readonly flushReplies: Effect.Effect<void>;
	readonly verifyPeer: (
		check: (socket: Socket) => Effect.Effect<boolean, RpFaultError>,
	) => Effect.Effect<boolean, RpFaultError>;
	readonly closed: Effect.Effect<void>;
	readonly isClosed: Effect.Effect<boolean>;
	readonly close: Effect.Effect<void>;
}

export interface MakeRunnerLinkOptions {
	readonly port: FramedDuplexPort;
	readonly onRequest: RunnerRequestHandler;
	readonly wireLimits?: WireLimits;
	readonly frameLimit?: number;
}

export function makeInMemoryFramedDuplexPair(): Effect.Effect<
	readonly [FramedDuplexPort, FramedDuplexPort]
> {
	return Effect.gen(function* () {
		const aToB = yield* Queue.unbounded<Uint8Array<ArrayBuffer>, Cause.Done>();
		const bToA = yield* Queue.unbounded<Uint8Array<ArrayBuffer>, Cause.Done>();
		const closedRef = yield* Ref.make(false);

		const closeAll = Ref.modify(closedRef, (already) => [already, true]).pipe(
			Effect.flatMap((already) =>
				already
					? Effect.void
					: Effect.all([Queue.end(aToB), Queue.end(bToA)], { discard: true }).pipe(Effect.asVoid),
			),
		);

		const makeSide = (
			tx: Queue.Queue<Uint8Array<ArrayBuffer>, Cause.Done>,
			rx: Queue.Queue<Uint8Array<ArrayBuffer>, Cause.Done>,
		): FramedDuplexPort => ({
			send: (bytes) =>
				Effect.gen(function* () {
					if (yield* Ref.get(closedRef)) {
						return yield* Effect.fail(
							makeRpFault(-32000, "RP transport closed", { code: "disconnected" }),
						);
					}
					const copy = new Uint8Array(bytes.byteLength);
					copy.set(bytes);
					const offered = yield* Queue.offer(tx, copy);
					if (!offered) {
						return yield* Effect.fail(
							makeRpFault(-32000, "RP transport closed", { code: "disconnected" }),
						);
					}
				}),
			incoming: Stream.fromQueue(rx),
			close: closeAll,
		});

		return [makeSide(aToB, bToA), makeSide(bToA, aToB)] as const;
	});
}

export function connectUnixSocketPort(
	socketPath: string,
	options?: { readonly signal?: AbortSignal },
): Effect.Effect<FramedDuplexPort, RpFaultError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			if (options?.signal?.aborted) {
				return yield* Effect.fail(
					makeRpFault(-32000, "Unix socket connection aborted", { code: "aborted" }),
				);
			}
			const incomingQueue = yield* Queue.unbounded<
				Uint8Array<ArrayBuffer>,
				RpFaultError | Cause.Done
			>();
			const closedRef = yield* Ref.make(false);

			const socket = yield* Effect.callback<Socket, RpFaultError>((resume) => {
				const sock = createConnection({ path: socketPath });
				let settled = false;

				const cleanupConnect = () => {
					sock.off("connect", onConnect);
					sock.off("error", onConnectError);
					sock.off("close", onEarlyClose);
					options?.signal?.removeEventListener("abort", onAbort);
				};

				const onConnect = () => {
					if (settled) return;
					settled = true;
					cleanupConnect();
					resume(Effect.succeed(sock));
				};

				const onConnectError = (error: Error) => {
					if (settled) return;
					settled = true;
					cleanupConnect();
					sock.destroy();
					resume(
						Effect.fail(
							makeRpFault(
								-32000,
								`Failed to connect to RP socket ${socketPath}: ${error.message}`,
								{
									code: "connect_failed",
								},
							),
						),
					);
				};

				const onEarlyClose = () => {
					if (settled) return;
					settled = true;
					cleanupConnect();
					resume(
						Effect.fail(
							makeRpFault(-32000, `RP socket ${socketPath} closed before connect`, {
								code: "disconnected",
							}),
						),
					);
				};

				const onAbort = () => {
					if (settled) return;
					settled = true;
					cleanupConnect();
					sock.destroy();
					resume(
						Effect.fail(makeRpFault(-32000, "Unix socket connection aborted", { code: "aborted" })),
					);
				};

				sock.once("connect", onConnect);
				sock.once("error", onConnectError);
				sock.once("close", onEarlyClose);
				options?.signal?.addEventListener("abort", onAbort, { once: true });

				return Effect.sync(() => {
					if (!settled) {
						settled = true;
						cleanupConnect();
						sock.destroy();
					}
				});
			});

			socket.on("data", (chunk: Buffer) => {
				const copy = new Uint8Array(chunk.byteLength);
				copy.set(chunk);
				Queue.offerUnsafe(incomingQueue, copy);
			});
			socket.on("error", (error: Error) => {
				Queue.failCauseUnsafe(
					incomingQueue,
					Cause.fail(makeRpFault(-32000, error.message, { code: "socket_error" })),
				);
			});
			socket.on("end", () => {
				Queue.endUnsafe(incomingQueue);
			});
			socket.once("close", () => {
				Queue.endUnsafe(incomingQueue);
			});

			const writeLock = yield* Semaphore.make(1);

			const closePort = Effect.gen(function* () {
				const already = yield* Ref.modify(closedRef, (c) => [c, true]);
				if (already) return;
				yield* Effect.sync(() => {
					socket.destroy();
				});
				yield* Queue.end(incomingQueue).pipe(Effect.ignore);
			});

			const send: FramedDuplexPort["send"] = (bytes) =>
				writeLock.withPermit(
					Effect.gen(function* () {
						if ((yield* Ref.get(closedRef)) || socket.destroyed) {
							return yield* Effect.fail(
								makeRpFault(-32000, "RP socket closed", { code: "disconnected" }),
							);
						}
						yield* Effect.callback<void, RpFaultError>((resume) => {
							let settled = false;
							let writeDone = false;
							let drainDone = false;

							const finish = () => {
								if (!settled && writeDone && drainDone) {
									settled = true;
									cleanup();
									resume(Effect.void);
								}
							};

							const fail = (error: Error) => {
								if (settled) return;
								settled = true;
								cleanup();
								resume(Effect.fail(makeRpFault(-32000, error.message, { code: "write_failed" })));
							};

							const onDrain = () => {
								drainDone = true;
								finish();
							};

							const onClose = () => {
								fail(new Error("RP socket closed during write"));
							};

							const cleanup = () => {
								socket.off("drain", onDrain);
								socket.off("close", onClose);
							};

							socket.once("close", onClose);
							const okWrite = socket.write(bytes, (err) => {
								if (err) {
									fail(err);
								} else {
									writeDone = true;
									finish();
								}
							});
							if (okWrite) {
								drainDone = true;
								finish();
							} else {
								socket.once("drain", onDrain);
							}

							return Effect.sync(cleanup);
						});
					}),
				);

			const port: FramedDuplexPort = {
				send,
				incoming: Stream.fromQueue(incomingQueue),
				close: closePort,
				verifyPeer: (check) => check(socket),
			};

			return port;
		}),
		(port) => port.close,
	);
}

export function createRunnerLink(
	options: MakeRunnerLinkOptions,
): Effect.Effect<RunnerLinkHandle, never, Scope.Scope> {
	return Effect.gen(function* () {
		const wireLimits = options.wireLimits ?? RP1_WIRE_LIMITS;
		const frameLimit = options.frameLimit ?? rpLimits.frameBytes;
		const scope = yield* Scope.Scope;

		const closedDeferred = yield* Deferred.make<void>();
		const closedRef = yield* Ref.make(false);
		let unwritable = false;
		const nextIdRef = yield* Ref.make(0);
		const writeLock = yield* Semaphore.make(1);

		const pendingCalls = new Map<number, Deferred.Deferred<Envelope, RpFaultError>>();
		const inboundInFlight = new Map<number, Fiber.Fiber<void, never>>();
		const replyWaiters = new Set<Deferred.Deferred<void>>();

		const sendFrame = (
			header: WireHeader,
			body?: Uint8Array<ArrayBuffer>,
		): Effect.Effect<void, RpFaultError> =>
			writeLock.withPermit(
				Effect.gen(function* () {
					if (yield* Ref.get(closedRef)) {
						return yield* Effect.fail(
							makeRpFault(-32000, "Runner link closed", { code: "disconnected" }),
						);
					}
					const framed = yield* Effect.try({
						try: () =>
							encodeFramedEnvelope(
								{ jsonrpc: "2.0", ...header },
								body,
								"none",
								wireLimits,
								frameLimit,
							),
						catch: toRpFault,
					});
					yield* options.port.send(framed).pipe(
						Effect.tapError(() => {
							unwritable = true;
							return options.port.close;
						}),
					);
				}),
			);

		const failAll = (reason: RpFaultError): Effect.Effect<void> =>
			Effect.gen(function* () {
				const already = yield* Ref.modify(closedRef, (c) => [c, true]);
				if (already) return;
				const outbound = [...pendingCalls.values()];
				pendingCalls.clear();
				for (const waiter of outbound) {
					yield* Deferred.fail(waiter, reason).pipe(Effect.ignore);
				}
				const inbound = [...inboundInFlight.values()];
				inboundInFlight.clear();
				if (inbound.length > 0) {
					yield* Fiber.interruptAll(inbound).pipe(Effect.ignore);
				}
				yield* options.port.close.pipe(Effect.ignore);
				yield* Deferred.succeed(closedDeferred, undefined).pipe(Effect.ignore);
			});

		const dispatchEnvelope = (envelope: Envelope): Effect.Effect<void, RpFaultError> =>
			Effect.gen(function* () {
				const { jsonrpc, id, method, params, result, error } = envelope.header;
				if (
					jsonrpc !== "2.0" ||
					(id !== undefined && (typeof id !== "number" || !Number.isSafeInteger(id)))
				) {
					return yield* Effect.fail(
						makeRpFault(-32600, "Invalid RP/1 JSON-RPC 2.0 envelope header", {
							code: "invalid_request",
						}),
					);
				}

				if (typeof method === "string") {
					if (result !== undefined || error !== undefined) {
						return yield* Effect.fail(
							makeRpFault(-32600, "RP/1 request must not include result or error", {
								code: "invalid_request",
							}),
						);
					}

					if (method === RP_CANCEL_METHOD) {
						const cancelId =
							params !== null &&
							typeof params === "object" &&
							"id" in params &&
							typeof (params as { readonly id?: unknown }).id === "number"
								? (params as { readonly id: number }).id
								: undefined;
						if (cancelId !== undefined) {
							const activeFiber = inboundInFlight.get(cancelId);
							if (activeFiber !== undefined) {
								inboundInFlight.delete(cancelId);
								yield* Fiber.interrupt(activeFiber).pipe(Effect.ignore);
							}
						}
						return;
					}

					const bodyCopy = envelope.body.byteLength > 0 ? envelope.body.slice() : EMPTY_BODY;
					const ownedEnvelope: Envelope = {
						header: envelope.header,
						body: bodyCopy,
						encoding: envelope.encoding,
					};

					const replyDone = yield* Deferred.make<void>();
					replyWaiters.add(replyDone);

					const handleEffect = Effect.gen(function* () {
						const exit = yield* Effect.exit(options.onRequest(method, params, ownedEnvelope, id));
						if (Exit.isSuccess(exit)) {
							const reply = exit.value;
							// invariant(rp-link): release ticket/resources strictly after RPC reply bytes finish writing on the transport.
							const sendAndNotify = Effect.gen(function* () {
								if (id !== undefined) {
									yield* sendFrame(
										{
											id,
											result: reply.result,
											...(reply.bodyField !== undefined ? { body: reply.bodyField } : {}),
										},
										reply.body,
									);
								}
								if (reply.afterReply !== undefined) {
									yield* reply.afterReply;
								}
							}).pipe(
								Effect.ensuring(reply.release ?? Effect.void),
								Effect.catchCause(() => Effect.void),
							);
							yield* sendAndNotify;
						} else if (Cause.hasInterruptsOnly(exit.cause)) {
							if (id !== undefined) {
								const cancelled = makeRpFault(-32000, "Request cancelled", {
									code: "cancelled",
								});
								yield* sendFrame({ id, error: cancelled.wire }).pipe(Effect.ignore);
							}
						} else {
							const failure = Cause.squash(exit.cause);
							const fault = toRpFault(failure);
							if (id !== undefined) {
								yield* sendFrame({ id, error: fault.wire }).pipe(Effect.ignore);
							}
						}
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (id !== undefined) inboundInFlight.delete(id);
								replyWaiters.delete(replyDone);
							}).pipe(Effect.andThen(Deferred.succeed(replyDone, undefined).pipe(Effect.ignore))),
						),
					);

					const fiber = yield* Effect.forkIn(handleEffect, scope);
					if (id !== undefined) {
						inboundInFlight.set(id, fiber);
					}
					return;
				}

				if (typeof id !== "number" || (result === undefined) === (error === undefined)) {
					return yield* Effect.fail(
						makeRpFault(-32600, "Invalid RP/1 response frame", { code: "invalid_request" }),
					);
				}

				const waiter = pendingCalls.get(id);
				if (waiter === undefined) return;
				pendingCalls.delete(id);

				if (error !== undefined) {
					if (
						error === null ||
						typeof error !== "object" ||
						!("code" in error) ||
						typeof (error as { readonly code?: unknown }).code !== "number" ||
						!("message" in error) ||
						typeof (error as { readonly message?: unknown }).message !== "string"
					) {
						return yield* Effect.fail(
							makeRpFault(-32600, "Malformed RP/1 error object", { code: "invalid_request" }),
						);
					}
					const errObj = error as {
						readonly code: number;
						readonly message: string;
						readonly data?: unknown;
					};
					const data =
						errObj.data !== null && typeof errObj.data === "object"
							? ({ ...(errObj.data as Record<string, unknown>) } as WireHeader)
							: {};
					yield* Deferred.fail(
						waiter,
						makeRpFault(errObj.code, errObj.message, data, {
							...(error as Record<string, unknown>),
						} as WireHeader),
					).pipe(Effect.ignore);
					return;
				}

				const responseBody = envelope.body.byteLength > 0 ? envelope.body.slice() : EMPTY_BODY;
				yield* Deferred.succeed(waiter, {
					header: envelope.header,
					body: responseBody,
					encoding: envelope.encoding,
				}).pipe(Effect.ignore);
			});

		const readLoop = Effect.gen(function* () {
			const decoder = new FrameDecoder(frameLimit);
			const decodeChunk = (
				chunk: Uint8Array<ArrayBuffer>,
			): Effect.Effect<readonly Envelope[], RpFaultError> =>
				Effect.try({
					try: () => {
						const frames: Envelope[] = [];
						decoder.push(chunk, (frameBytes) => {
							frames.push(decodeEnvelope(frameBytes, wireLimits));
						});
						return frames;
					},
					catch: toRpFault,
				});

			yield* Stream.runForEach(options.port.incoming, (chunk) =>
				decodeChunk(chunk).pipe(
					Effect.flatMap((envelopes) =>
						Effect.forEach(envelopes, (env) => dispatchEnvelope(env), { discard: true }),
					),
				),
			);

			yield* Effect.try({
				try: () => {
					decoder.finish();
				},
				catch: toRpFault,
			});

			yield* failAll(makeRpFault(-32000, "Daemon ended the RP/1 stream", { code: "disconnected" }));
		}).pipe(
			Effect.catch((fault) =>
				Effect.gen(function* () {
					if (fault.code === -32700 || fault.code === -32600) {
						yield* sendFrame({ id: null, error: fault.wire }).pipe(Effect.ignore);
					}
					yield* failAll(fault);
				}),
			),
			Effect.catchCause(() =>
				failAll(makeRpFault(-32000, "RP/1 reader terminated", { code: "disconnected" })),
			),
		);

		const readerFiber = yield* Effect.forkIn(readLoop, scope);

		yield* Effect.addFinalizer(() =>
			failAll(makeRpFault(-32000, "Runner link disposed", { code: "closed" })).pipe(
				Effect.andThen(Fiber.interrupt(readerFiber).pipe(Effect.ignore)),
			),
		);

		const cancelOutbound: RunnerLinkHandle["cancelOutbound"] = (requestId) =>
			Effect.gen(function* () {
				const waiter = pendingCalls.get(requestId);
				if (waiter !== undefined) {
					pendingCalls.delete(requestId);
					yield* Deferred.fail(
						waiter,
						makeRpFault(-32000, "Outbound RP call cancelled", { code: "cancelled" }),
					).pipe(Effect.ignore);
				}
				yield* sendFrame({ method: RP_CANCEL_METHOD, params: { id: requestId } }).pipe(
					Effect.ignore,
				);
			});

		const call: RunnerLinkHandle["call"] = (method, params, callOptions) =>
			Effect.gen(function* () {
				if (callOptions?.signal?.aborted) {
					return yield* Effect.fail(
						makeRpFault(-32000, "RP call aborted before send", { code: "aborted" }),
					);
				}
				const id = yield* Ref.updateAndGet(nextIdRef, (n) => n + 1);
				const waiter = yield* Deferred.make<Envelope, RpFaultError>();
				pendingCalls.set(id, waiter);

				const cleanup = (wasInterruptedOrAborted: boolean) =>
					Effect.gen(function* () {
						const removed = pendingCalls.delete(id);
						if (removed && wasInterruptedOrAborted) {
							yield* sendFrame({ method: RP_CANCEL_METHOD, params: { id } }).pipe(Effect.ignore);
						}
					});

				const executeCall = Effect.gen(function* () {
					yield* sendFrame({ id, method, params }, callOptions?.body);
					let waitEffect: Effect.Effect<Envelope, RpFaultError> = Deferred.await(waiter);
					if (callOptions?.timeoutMs !== undefined) {
						const clock = yield* Clock.Clock;
						const timeoutEffect = clock.sleep(Duration.millis(callOptions.timeoutMs)).pipe(
							Effect.andThen(
								Effect.fail(
									makeRpFault(
										-32000,
										`RP call ${method} timed out after ${callOptions.timeoutMs}ms`,
										{
											code: "timeout",
										},
									),
								),
							),
						);
						waitEffect = Effect.raceFirst(waitEffect, timeoutEffect);
					}
					if (callOptions?.signal !== undefined) {
						const abortEffect = awaitAbortSignal(callOptions.signal).pipe(
							Effect.mapError(() =>
								makeRpFault(-32000, `RP call ${method} aborted`, { code: "aborted" }),
							),
						);
						waitEffect = Effect.raceFirst(waitEffect, abortEffect);
					}
					return yield* waitEffect;
				}).pipe(
					Effect.onExit((exit) =>
						cleanup(
							Exit.isFailure(exit) &&
								(Cause.hasInterruptsOnly(exit.cause) ||
									(Cause.squash(exit.cause) instanceof RpFaultError &&
										((Cause.squash(exit.cause) as RpFaultError).data.code === "aborted" ||
											(Cause.squash(exit.cause) as RpFaultError).data.code === "timeout"))),
						),
					),
				);

				return yield* executeCall;
			});

		const notify: RunnerLinkHandle["notify"] = (method, params, body) =>
			sendFrame({ method, params }, body);

		const flushReplies: Effect.Effect<void> = Effect.suspend(() => {
			const snapshot = [...replyWaiters];
			if (snapshot.length === 0) return Effect.void;
			return Effect.forEach(snapshot, (d) => Deferred.await(d), {
				concurrency: "unbounded",
				discard: true,
			});
		});

		const verifyPeer: RunnerLinkHandle["verifyPeer"] = (check) =>
			options.port.verifyPeer ? options.port.verifyPeer(check) : Effect.succeed(true);

		return {
			call,
			notify,
			cancelOutbound,
			flushReplies,
			verifyPeer,
			closed: Deferred.await(closedDeferred),
			isClosed: Effect.map(Ref.get(closedRef), (closed) => closed || unwritable),
			close: failAll(makeRpFault(-32000, "Runner link closed", { code: "closed" })),
		};
	});
}

export interface RunnerHelloConfig {
	readonly spawnSecret: string;
	readonly runnerInstanceId: string;
	readonly threadId: ThreadId;
	readonly mode: RpRunnerMode;
	readonly pid?: number;
	readonly processIdentity?: { readonly bootId: string; readonly processStart: string };
	readonly runnerVersion: string;
	readonly offeredVersions?: readonly string[];
	readonly features?: Readonly<Record<string, string>>;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly wake: RpWake;
	readonly summary: RpRunnerSummary;
	readonly expectedDaemonInstanceId?: string;
	readonly verifyAdoptingDaemon?: (
		daemonInstanceId: string,
		link: RunnerLinkHandle,
	) => Effect.Effect<boolean, RpFaultError>;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface ValidatedHelloResult {
	readonly selectedVersion: string;
	readonly daemonInstanceId: string;
	readonly adoptedDaemon: boolean;
	readonly subscriptions: readonly RpSubscription[];
	readonly policyRecordCursor?: string;
	readonly hold: boolean;
	readonly features?: Readonly<Record<string, string>>;
	readonly raw: RpHelloResult;
}

export function performRunnerHello(
	link: RunnerLinkHandle,
	config: RunnerHelloConfig,
): Effect.Effect<ValidatedHelloResult, RpFaultError> {
	return Effect.gen(function* () {
		const offered = config.offeredVersions ?? [RP_PROTOCOL_VERSION];
		if (offered.length === 0) {
			return yield* Effect.fail(
				makeRpFault(-32602, "runner.hello requires at least one offered RP version", {
					code: "invalid_hello",
				}),
			);
		}
		const identity =
			config.processIdentity ??
			(yield* Effect.try({
				try: () => {
					const proc = readProcessIdentitySync();
					return { bootId: proc.bootId, processStart: proc.processStart };
				},
				catch: (error) =>
					makeRpFault(
						-32000,
						`Unable to read runner process identity: ${error instanceof Error ? error.message : String(error)}`,
						{ code: "process_identity_unavailable" },
					),
			}));

		const helloPayload = yield* Effect.try({
			try: () =>
				decodeHello({
					secret: config.spawnSecret,
					runnerInstanceId: config.runnerInstanceId,
					threadId: config.threadId,
					mode: config.mode,
					pid: config.pid ?? process.pid,
					identity,
					version: config.runnerVersion,
					rp: [...offered],
					writerEpoch: config.writerEpoch,
					placementEpoch: config.placementEpoch,
					wake: config.wake,
					summary: config.summary,
					...(config.features !== undefined ? { features: config.features } : {}),
				}),
			catch: (error) =>
				makeRpFault(
					-32602,
					`Invalid runner.hello payload: ${error instanceof Error ? error.message : String(error)}`,
					{ code: "invalid_hello" },
				),
		});

		const replyFrame = yield* link.call("runner.hello", helloPayload, {
			...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
			...(config.signal !== undefined ? { signal: config.signal } : {}),
		});

		const result = yield* Effect.try({
			try: () => decodeHelloResult(replyFrame.header.result),
			catch: (error) =>
				makeRpFault(
					-32600,
					`Invalid daemon runner.hello reply: ${error instanceof Error ? error.message : String(error)}`,
					{ code: "invalid_hello_reply" },
				),
		});

		if (!offered.includes(result.rp)) {
			return yield* Effect.fail(
				makeRpFault(
					-32000,
					`Daemon selected unoffered RP version "${result.rp}" (offered: ${offered.join(", ")})`,
					{ code: "version_mismatch", selected: result.rp },
				),
			);
		}

		let adoptedDaemon = false;
		if (
			config.expectedDaemonInstanceId !== undefined &&
			result.daemonInstanceId !== config.expectedDaemonInstanceId
		) {
			if (!config.verifyAdoptingDaemon) {
				return yield* Effect.fail(
					makeRpFault(
						-32000,
						`Daemon instance "${result.daemonInstanceId}" does not match expected boot daemon "${config.expectedDaemonInstanceId}"`,
						{ code: "daemon_identity_mismatch" },
					),
				);
			}
			const verified = yield* config.verifyAdoptingDaemon(result.daemonInstanceId, link);
			if (!verified) {
				return yield* Effect.fail(
					makeRpFault(
						-32000,
						`Adopting daemon "${result.daemonInstanceId}" failed identity verification`,
						{ code: "daemon_identity_mismatch" },
					),
				);
			}
			adoptedDaemon = true;
		} else if (
			config.expectedDaemonInstanceId === undefined &&
			config.verifyAdoptingDaemon !== undefined
		) {
			const verified = yield* config.verifyAdoptingDaemon(result.daemonInstanceId, link);
			if (!verified) {
				return yield* Effect.fail(
					makeRpFault(-32000, `Daemon "${result.daemonInstanceId}" failed identity verification`, {
						code: "daemon_identity_mismatch",
					}),
				);
			}
		}

		return {
			selectedVersion: result.rp,
			daemonInstanceId: result.daemonInstanceId,
			adoptedDaemon,
			subscriptions: result.subscriptions,
			...(result.policyRecordCursor !== undefined
				? { policyRecordCursor: result.policyRecordCursor }
				: {}),
			hold: result.hold,
			...(result.features !== undefined ? { features: result.features } : {}),
			raw: result,
		};
	});
}

export interface IdleTicket {
	readonly id: number;
	readonly release: Effect.Effect<void>;
}

export interface IdleTicketTracker {
	readonly reserve: Effect.Effect<IdleTicket, RunnerError>;
	readonly activeCount: Effect.Effect<number>;
	readonly isIdle: Effect.Effect<boolean>;
	readonly stopAdmission: Effect.Effect<void>;
	readonly isAdmitting: Effect.Effect<boolean>;
	readonly awaitDrained: Effect.Effect<void>;
}

export function createIdleTicketTracker(): Effect.Effect<IdleTicketTracker> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make<{
			readonly admitting: boolean;
			readonly nextId: number;
			readonly active: ReadonlySet<number>;
		}>({
			admitting: true,
			nextId: 0,
			active: new Set<number>(),
		});
		const drainedWaiters = new Set<Deferred.Deferred<void>>();

		const notifyIfDrained = (state: {
			readonly admitting: boolean;
			readonly active: ReadonlySet<number>;
		}): Effect.Effect<void> => {
			if (state.active.size > 0 || drainedWaiters.size === 0) return Effect.void;
			const toWake = [...drainedWaiters];
			drainedWaiters.clear();
			return Effect.forEach(toWake, (d) => Deferred.succeed(d, undefined).pipe(Effect.ignore), {
				discard: true,
			});
		};

		const reserve: IdleTicketTracker["reserve"] = Effect.gen(function* () {
			const allocated = yield* Ref.modify(stateRef, (state) => {
				if (!state.admitting) {
					return [undefined as number | undefined, state] as const;
				}
				const id = state.nextId + 1;
				const nextActive = new Set(state.active);
				nextActive.add(id);
				return [id, { admitting: state.admitting, nextId: id, active: nextActive }] as const;
			});
			if (allocated === undefined) {
				return yield* Effect.fail(
					new RunnerError({
						code: "closed",
						message: "Runner request admission is closed",
					}),
				);
			}
			let released = false;
			const release = Effect.suspend(() => {
				if (released) return Effect.void;
				released = true;
				return Ref.modify(stateRef, (state) => {
					const nextActive = new Set(state.active);
					nextActive.delete(allocated);
					const nextState = { ...state, active: nextActive };
					return [nextState, nextState] as const;
				}).pipe(Effect.flatMap(notifyIfDrained));
			});
			return { id: allocated, release };
		});

		const stopAdmission = Ref.update(stateRef, (state) => ({
			...state,
			admitting: false,
		}));

		const awaitDrained = Effect.gen(function* () {
			const current = yield* Ref.get(stateRef);
			if (current.active.size === 0) return;
			const waiter = yield* Deferred.make<void>();
			drainedWaiters.add(waiter);
			const recheck = yield* Ref.get(stateRef);
			if (recheck.active.size === 0) {
				drainedWaiters.delete(waiter);
				return;
			}
			yield* Deferred.await(waiter);
		});

		return {
			reserve,
			activeCount: Ref.get(stateRef).pipe(Effect.map((s) => s.active.size)),
			isIdle: Ref.get(stateRef).pipe(Effect.map((s) => s.active.size === 0)),
			stopAdmission,
			isAdmitting: Ref.get(stateRef).pipe(Effect.map((s) => s.admitting)),
			awaitDrained,
		};
	});
}

interface QueuedMutationItem {
	readonly execute: Effect.Effect<void>;
}

export interface SerializedMutationQueue {
	readonly submit: <A, E>(
		effect: Effect.Effect<A, E>,
	) => Effect.Effect<{ readonly value: A; readonly ticket: IdleTicket }, E | RunnerError>;
	readonly submitForRpc: (
		effect: Effect.Effect<RpReply, RpFaultError | RunnerError>,
	) => Effect.Effect<RpReply, RpFaultError | RunnerError>;
	readonly tickets: IdleTicketTracker;
	readonly stopAdmission: Effect.Effect<void>;
	readonly drain: Effect.Effect<void>;
}

export function createSerializedMutationQueue(): Effect.Effect<
	SerializedMutationQueue,
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const tickets = yield* createIdleTicketTracker();
		const queue = yield* Queue.unbounded<QueuedMutationItem, Cause.Done>();
		const queueClosedRef = yield* Ref.make(false);

		const consumer = Effect.forever(
			Queue.take(queue).pipe(Effect.flatMap((item) => item.execute)),
		).pipe(Effect.catchCause(() => Effect.void));

		const consumerFiber = yield* Effect.forkIn(consumer, scope);

		yield* Effect.addFinalizer(() =>
			tickets.stopAdmission.pipe(
				Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
				Effect.andThen(Fiber.interrupt(consumerFiber).pipe(Effect.ignore)),
			),
		);

		const submit: SerializedMutationQueue["submit"] = <A, E>(effect: Effect.Effect<A, E>) =>
			Effect.gen(function* () {
				const ticket = yield* tickets.reserve;
				const resultDeferred = yield* Deferred.make<A, E | RunnerError>();

				const queued = yield* Queue.offer(queue, {
					execute: Effect.exit(effect).pipe(
						Effect.flatMap((exit) => Deferred.done(resultDeferred, exit)),
						Effect.asVoid,
					),
				});

				if (!queued) {
					yield* ticket.release;
					return yield* Effect.fail(
						new RunnerError({ code: "closed", message: "Mutation queue is closed" }),
					);
				}

				const value = yield* Deferred.await(resultDeferred).pipe(
					Effect.onExit((exit) => (Exit.isFailure(exit) ? ticket.release : Effect.void)),
				);

				return { value, ticket };
			});

		// invariant(rp-session): hold the reserved idle ticket until the RPC reply frame finishes writing via RpReply.release so idle unload cannot race an in-flight mutation reply.
		const submitForRpc: SerializedMutationQueue["submitForRpc"] = (effect) =>
			submit(effect).pipe(
				Effect.map(({ value, ticket }) => ({
					...value,
					release: value.release
						? value.release.pipe(Effect.ensuring(ticket.release))
						: ticket.release,
				})),
			);

		const stopAdmission = tickets.stopAdmission;

		const drain: Effect.Effect<void> = Effect.gen(function* () {
			yield* tickets.stopAdmission;
			yield* tickets.awaitDrained;
			const alreadyEnded = yield* Ref.modify(queueClosedRef, (c) => [c, true]);
			if (!alreadyEnded) {
				yield* Queue.end(queue).pipe(Effect.ignore);
				yield* Fiber.join(consumerFiber).pipe(Effect.ignore);
			}
		});

		return {
			submit,
			submitForRpc,
			tickets,
			stopAdmission,
			drain,
		};
	});
}

export interface DaemonSessionOptions {
	readonly connect: (
		onRequest: RunnerRequestHandler,
		reconnect: boolean,
		signal?: AbortSignal,
	) => Effect.Effect<RunnerLinkHandle, RpFaultError, Scope.Scope>;
	readonly buildHello: (
		reconnect: boolean,
	) => Effect.Effect<RunnerHelloConfig, RpFaultError | RunnerError>;
	readonly onRequest: RunnerRequestHandler;
	readonly onRestore?: (
		hello: ValidatedHelloResult,
		link: RunnerLinkHandle,
	) => Effect.Effect<void, RpFaultError | RunnerError>;
	readonly onDisconnect?: Effect.Effect<void>;
	readonly refreshSummary: Effect.Effect<RpRunnerSummary, RpFaultError | RunnerError>;
	readonly buildUnloading?: (summary: RpRunnerSummary) => Effect.Effect<
		{
			readonly wake: RpWake;
			readonly liveCommands: readonly {
				readonly cmdId: string;
				readonly pid: number;
				readonly ttlAt: number;
			}[];
			readonly cleanClose: boolean;
		},
		RpFaultError | RunnerError
	>;
	readonly disconnectedExitMs?: number;
	readonly redialPolicy?: RetryPolicy;
	readonly mutationMethods?: ReadonlySet<string>;
}

export interface DaemonSessionService {
	readonly initialHello: ValidatedHelloResult;
	readonly currentLink: Effect.Effect<RunnerLinkHandle | undefined>;
	readonly isOnline: Effect.Effect<boolean>;
	readonly canUnload: Effect.Effect<boolean>;
	readonly mutations: SerializedMutationQueue;
	readonly call: (
		method: string,
		params: WireHeader,
		options?: RunnerCallOptions,
	) => Effect.Effect<Envelope, RpFaultError>;
	readonly retryDisconnectedCall: (
		method: string,
		params: WireHeader,
		options?: RunnerCallOptions,
	) => Effect.Effect<Envelope, RpFaultError>;
	readonly notify: (
		method: string,
		params: WireHeader,
		body?: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<void, RpFaultError>;
	readonly closeGracefully: Effect.Effect<RpRunnerSummary | undefined, RpFaultError | RunnerError>;
	readonly lost: Effect.Effect<void>;
}

export class DaemonSession extends Context.Service<DaemonSession, DaemonSessionService>()(
	"@hudson/runner/DaemonSession",
) {}

const DEFAULT_MUTATION_METHODS: ReadonlySet<string> = new Set([
	"thread.deliver",
	"thread.rewind",
	"thread.compact",
]);

export function makeDaemonSession(
	options: DaemonSessionOptions,
): Effect.Effect<DaemonSessionService, RpFaultError | RunnerError, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const mutations = yield* createSerializedMutationQueue();
		const mutationMethods = options.mutationMethods ?? DEFAULT_MUTATION_METHODS;
		const disconnectedExitMs = options.disconnectedExitMs ?? DEFAULT_DISCONNECTED_EXIT_MS;
		const redialPolicy = options.redialPolicy ?? RUNNER_REDIAL_POLICY;

		const activeRef = yield* Ref.make<RunnerLinkHandle | undefined>(undefined);
		const closingRef = yield* Ref.make(false);
		const closedDeferred = yield* Deferred.make<void>();
		const lostDeferred = yield* Deferred.make<void>();
		const onlineWaiters = new Set<Deferred.Deferred<RunnerLinkHandle>>();

		const wakeOnlineWaiters = (link: RunnerLinkHandle) => {
			const waiters = [...onlineWaiters];
			onlineWaiters.clear();
			return Effect.forEach(waiters, (w) => Deferred.succeed(w, link), { discard: true });
		};
		// invariant(rp-session): when the daemon is gone for good the runner stops on `lost` and its successor resumes the open turn, so waiting calls fail only after that stop; a fault before it would be journaled as an answer.
		const lostAndStopped = Deferred.await(lostDeferred).pipe(
			Effect.andThen(clock.sleep(Duration.millis(LOST_STOP_GRACE_MS))),
		);
		const sessionClosed = () => makeRpFault(-32000, "Daemon session closed", { code: "closed" });

		const dispatchRequest: RunnerRequestHandler = (method, params, frame, requestId) => {
			const execute = options.onRequest(method, params, frame, requestId);
			return mutationMethods.has(method)
				? mutations.submitForRpc(execute)
				: Effect.acquireUseRelease(
						mutations.tickets.reserve,
						() => execute,
						(ticket) => ticket.release,
					);
		};

		const dial = (
			reconnect: boolean,
			signal?: AbortSignal,
		): Effect.Effect<
			{
				readonly link: RunnerLinkHandle;
				readonly hello: ValidatedHelloResult;
				readonly linkScope: Scope.Closeable;
				readonly admit: Effect.Effect<void>;
			},
			RpFaultError | RunnerError
		> =>
			Effect.gen(function* () {
				const linkScope = yield* Scope.make();
				const admissionGate = yield* Deferred.make<boolean>();

				const gatedHandler: RunnerRequestHandler = (method, params, frame, requestId) =>
					Effect.gen(function* () {
						const admitted = yield* Deferred.await(admissionGate);
						if (!admitted) {
							return yield* Effect.fail(
								makeRpFault(-32000, "Daemon handshake refused", { code: "not_authenticated" }),
							);
						}
						return yield* dispatchRequest(method, params, frame, requestId);
					});

				const establish = Effect.gen(function* () {
					const link = yield* options
						.connect(gatedHandler, reconnect, signal)
						.pipe(Scope.provide(linkScope));
					const helloConfig = yield* options.buildHello(reconnect);
					const hello = yield* performRunnerHello(link, {
						...helloConfig,
						...(signal !== undefined ? { signal } : {}),
					});
					return { link, hello };
				}).pipe(
					Effect.onExit((exit) =>
						Exit.isFailure(exit)
							? Deferred.succeed(admissionGate, false).pipe(
									Effect.ignore,
									Effect.andThen(Scope.close(linkScope, Exit.void).pipe(Effect.ignore)),
								)
							: Effect.void,
					),
				);

				const { link, hello } = yield* establish;

				return {
					link,
					hello,
					linkScope,
					admit: Deferred.succeed(admissionGate, true).pipe(Effect.asVoid),
				};
			});

		const first = yield* dial(false);
		let currentLinkScope: Scope.Closeable | undefined = first.linkScope;
		if (options.onRestore !== undefined) {
			yield* options
				.onRestore(first.hello, first.link)
				.pipe(
					Effect.onExit((exit) =>
						Exit.isFailure(exit)
							? Scope.close(first.linkScope, Exit.void).pipe(Effect.ignore)
							: Effect.void,
					),
				);
		}
		yield* Ref.set(activeRef, first.link);
		yield* first.admit;
		yield* wakeOnlineWaiters(first.link);

		const monitorLoop = Effect.gen(function* () {
			let current = first.link;
			while (!(yield* Ref.get(closingRef))) {
				yield* current.closed;
				if (yield* Ref.get(closingRef)) break;
				yield* Ref.set(activeRef, undefined);
				if (currentLinkScope !== undefined) {
					const staleScope = currentLinkScope;
					currentLinkScope = undefined;
					yield* Scope.close(staleScope, Exit.void).pipe(Effect.ignore);
				}
				if (options.onDisconnect !== undefined) {
					yield* options.onDisconnect.pipe(Effect.ignore);
				}
				const deadlineMs = clock.currentTimeMillisUnsafe() + disconnectedExitMs;
				let attempt = 1;
				let reconnected: RunnerLinkHandle | undefined;

				while (!(yield* Ref.get(closingRef))) {
					const nowMs = clock.currentTimeMillisUnsafe();
					if (nowMs >= deadlineMs) return;
					const delayMs = Math.min(
						computeRetryDelayMs(redialPolicy, { attempt }),
						Math.max(0, deadlineMs - nowMs),
					);
					yield* clock.sleep(Duration.millis(delayMs));
					if (yield* Ref.get(closingRef)) return;
					attempt += 1;

					const attemptExit = yield* Effect.exit(dial(true));
					if (Exit.isSuccess(attemptExit)) {
						const next = attemptExit.value;
						const restoreExit = options.onRestore
							? yield* Effect.exit(options.onRestore(next.hello, next.link))
							: Exit.void;
						if (Exit.isFailure(restoreExit)) {
							yield* Scope.close(next.linkScope, Exit.void).pipe(Effect.ignore);
							continue;
						}
						currentLinkScope = next.linkScope;
						yield* Ref.set(activeRef, next.link);
						yield* next.admit;
						yield* wakeOnlineWaiters(next.link);
						reconnected = next.link;
						break;
					}
					const err = Cause.squash(attemptExit.cause);
					if (
						err instanceof RpFaultError &&
						(err.data.code === "version_mismatch" ||
							err.data.code === "daemon_identity_mismatch" ||
							err.data.code === "invalid_hello_reply")
					)
						return;
				}

				if (reconnected === undefined) break;
				current = reconnected;
			}
		}).pipe(
			Effect.ensuring(
				Effect.flatMap(Ref.get(closingRef), (closing) =>
					Deferred.succeed(closing ? closedDeferred : lostDeferred, undefined),
				),
			),
		);

		const monitorFiber = yield* Effect.forkIn(monitorLoop, scope);

		const awaitOnline = (signal?: AbortSignal): Effect.Effect<RunnerLinkHandle, RpFaultError> =>
			Effect.gen(function* () {
				if (signal?.aborted) {
					return yield* Effect.fail(
						makeRpFault(-32000, "Daemon call aborted", { code: "aborted" }),
					);
				}
				if (yield* Ref.get(closingRef)) {
					return yield* Effect.fail(sessionClosed());
				}
				const existing = yield* Ref.get(activeRef);
				if (existing !== undefined && !(yield* existing.isClosed)) {
					return existing;
				}
				const waiter = yield* Deferred.make<RunnerLinkHandle>();
				onlineWaiters.add(waiter);
				const recheck = yield* Ref.get(activeRef);
				if (recheck !== undefined && !(yield* recheck.isClosed)) {
					onlineWaiters.delete(waiter);
					return recheck;
				}
				const waitEffect = Effect.raceFirst(
					Deferred.await(waiter),
					Effect.raceFirst(Deferred.await(closedDeferred), lostAndStopped).pipe(
						Effect.andThen(Effect.fail(sessionClosed())),
					),
				).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							onlineWaiters.delete(waiter);
						}),
					),
				);
				if (signal !== undefined) {
					return yield* Effect.raceFirst(
						waitEffect,
						awaitAbortSignal(signal).pipe(
							Effect.mapError(() =>
								makeRpFault(-32000, "Daemon call aborted", { code: "aborted" }),
							),
						),
					);
				}
				return yield* waitEffect;
			});

		const call: DaemonSessionService["call"] = (method, params, callOptions) =>
			awaitOnline(callOptions?.signal).pipe(
				Effect.flatMap((link) => link.call(method, params, callOptions)),
			);

		const retryDisconnectedCall: DaemonSessionService["retryDisconnectedCall"] = (
			method,
			params,
			callOptions,
		) =>
			Effect.gen(function* () {
				for (;;) {
					const link = yield* awaitOnline(callOptions?.signal);
					const exit = yield* Effect.exit(link.call(method, params, callOptions));
					if (Exit.isSuccess(exit)) {
						return exit.value;
					}
					if (callOptions?.signal?.aborted) {
						return yield* Effect.fail(
							makeRpFault(-32000, "Daemon call aborted", { code: "aborted" }),
						);
					}
					const err = Cause.squash(exit.cause);
					if (!(yield* link.isClosed) || (yield* Ref.get(closingRef))) {
						return yield* Effect.fail(toRpFault(err));
					}
				}
			});

		const notify: DaemonSessionService["notify"] = (method, params, body) =>
			Effect.gen(function* () {
				const link = yield* Ref.get(activeRef);
				if (link !== undefined && !(yield* link.isClosed)) {
					const exit = yield* Effect.exit(link.notify(method, params, body));
					if (Exit.isSuccess(exit)) return;
					if (!(yield* link.isClosed)) {
						return yield* Effect.fail(toRpFault(Cause.squash(exit.cause)));
					}
				}
				if (SAMPLED_NOTIFICATIONS.has(method)) {
					return;
				}
				const nextLink = yield* awaitOnline();
				if (method !== "runner.update") {
					yield* nextLink.notify(method, params, body);
				}
			});

		// invariant(rp-session): graceful close drain sequence strictly executes: stop admission -> drain admitted mutations & flush RPC replies -> refresh final summary -> send close summary/unloading -> close link.
		const closeGracefully: DaemonSessionService["closeGracefully"] = Effect.gen(function* () {
			const alreadyClosing = yield* Ref.modify(closingRef, (c) => [c, true]);
			if (alreadyClosing) {
				yield* Deferred.await(closedDeferred);
				return undefined;
			}

			yield* mutations.stopAdmission;
			yield* mutations.drain;

			const activeLink = yield* Ref.get(activeRef);
			if (activeLink !== undefined) {
				yield* activeLink.flushReplies;
			}

			const finalSummary = yield* options.refreshSummary;

			if (activeLink !== undefined && !(yield* activeLink.isClosed)) {
				yield* activeLink.notify("runner.summary", { summary: finalSummary }).pipe(Effect.ignore);
				if (options.buildUnloading !== undefined) {
					const unloading = yield* options.buildUnloading(finalSummary);
					yield* activeLink.call("runner.unloading", unloading).pipe(Effect.ignore);
				}
				yield* activeLink.close;
			}

			yield* Ref.set(activeRef, undefined);
			if (currentLinkScope !== undefined) {
				const scopeToClose = currentLinkScope;
				currentLinkScope = undefined;
				yield* Scope.close(scopeToClose, Exit.void).pipe(Effect.ignore);
			}
			yield* Fiber.interrupt(monitorFiber).pipe(Effect.ignore);
			yield* Deferred.succeed(closedDeferred, undefined).pipe(Effect.ignore);
			return finalSummary;
		});

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				yield* Ref.set(closingRef, true);
				yield* mutations.stopAdmission;
				const link = yield* Ref.get(activeRef);
				if (link !== undefined) {
					yield* link.close;
				}
				if (currentLinkScope !== undefined) {
					const scopeToClose = currentLinkScope;
					currentLinkScope = undefined;
					yield* Scope.close(scopeToClose, Exit.void).pipe(Effect.ignore);
				}
				yield* Fiber.interrupt(monitorFiber).pipe(Effect.ignore);
				yield* Deferred.succeed(closedDeferred, undefined).pipe(Effect.ignore);
			}),
		);

		return {
			initialHello: first.hello,
			currentLink: Ref.get(activeRef),
			isOnline: Ref.get(activeRef).pipe(
				Effect.flatMap((l) =>
					l === undefined ? Effect.succeed(false) : l.isClosed.pipe(Effect.map((c) => !c)),
				),
			),
			canUnload: mutations.tickets.isIdle,
			mutations,
			call,
			retryDisconnectedCall,
			notify,
			closeGracefully,
			lost: Deferred.await(lostDeferred),
		};
	});
}
