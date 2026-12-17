import { FrameDecoder, ProtocolFrameError } from "@hudson/protocol/frame";
import {
	applyStreamWindowCredit,
	consumeStreamWindowSend,
	createStreamWindow,
	decodeToolsProxyPayload,
	encodeToolsProxyFrame,
	type FsListParams,
	type FsListResult,
	type FsReadParams,
	type FsReadResult,
	type FsStatParams,
	type FsStatResult,
	type FsUnwatchParams,
	type FsUnwatchResult,
	type FsWatchEventKind,
	type FsWatchParams,
	type FsWatchResult,
	type FsWriteParams,
	type FsWriteResult,
	type ProcExecParams,
	type ProcExecResult,
	type ProcessSignal,
	type ProcSignalParams,
	type ProcSignalResult,
	type PtyCloseParams,
	type PtyCloseResult,
	type PtyOpenParams,
	type PtyOpenResult,
	type PtyResizeParams,
	type PtyResizeResult,
	type PtySignalParams,
	type PtySignalResult,
	type StreamWindowState,
	TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES,
	TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS,
	TOOLS_PROXY_MAX_FRAME_BYTES,
	TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES,
	TOOLS_PROXY_MAX_VERSION,
	TOOLS_PROXY_MIN_VERSION,
	TOOLS_PROXY_PROTOCOL_VERSION,
	type ToolsProxyErrorCode,
	type ToolsProxyErrorPayload,
	type ToolsProxyEventHeader,
	type ToolsProxyFrame,
	type ToolsProxyHello,
	type ToolsProxyHelloAck,
	ToolsProxyProtocolError,
	type ToolsProxyRequestHeader,
	type ToolsProxyResponseHeader,
	validateToolsProxyHello,
} from "@hudson/protocol/tools-proxy";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { SandboxProxyError } from "./types.ts";

interface SandboxProxyTransport {
	readonly incoming: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError>;
	readonly send: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<void, SandboxProxyError>;
	readonly close: Effect.Effect<void>;
}

interface RpcCallOptions {
	readonly requestId?: string;
	readonly timeout?: Duration.Input;
	readonly signal?: AbortSignal;
}

interface StreamWriteOptions {
	readonly eof?: boolean;
	readonly waitForCredit?: boolean;
	readonly noSplit?: boolean;
	readonly timeout?: Duration.Input;
	readonly signal?: AbortSignal;
}

type FsWatchEvent = Extract<ToolsProxyEventHeader, { readonly event: "fs.watch.event" }>;
type ProcExitEvent = Extract<ToolsProxyEventHeader, { readonly event: "proc.exit" }>;
type PtyExitEvent = Extract<ToolsProxyEventHeader, { readonly event: "pty.exit" }>;

interface SandboxProxyWatchHandle {
	readonly watchId: string;
	readonly events: Stream.Stream<FsWatchEvent, SandboxProxyError>;
	readonly unwatch: Effect.Effect<boolean, SandboxProxyError>;
}

interface SandboxProxyProcessHandle {
	readonly requestId: string;
	readonly pid: number;
	readonly stdoutStreamId: string;
	readonly stderrStreamId?: string;
	readonly stdinStreamId?: string;
	readonly stdout: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError>;
	readonly stderr?: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError>;
	readonly writeStdin: (
		chunk: Uint8Array,
		options?: StreamWriteOptions,
	) => Effect.Effect<void, SandboxProxyError>;
	readonly grantCredit: (
		streamId: string,
		grantBytes: number,
		grantChunks: number,
	) => Effect.Effect<void, SandboxProxyError>;
	readonly signal: (signal: ProcessSignal) => Effect.Effect<boolean, SandboxProxyError>;
	readonly cancel: (reason?: string) => Effect.Effect<void, SandboxProxyError>;
	readonly waitExit: Effect.Effect<ProcExitEvent, SandboxProxyError>;
}

interface SandboxProxyPtyHandle {
	readonly requestId: string;
	readonly ptyId: string;
	readonly pid: number;
	readonly outputStreamId: string;
	readonly inputStreamId: string;
	readonly output: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError>;
	readonly writeInput: (
		chunk: Uint8Array,
		options?: StreamWriteOptions,
	) => Effect.Effect<void, SandboxProxyError>;
	readonly grantCredit: (
		grantBytes: number,
		grantChunks: number,
	) => Effect.Effect<void, SandboxProxyError>;
	readonly resize: (
		cols: number,
		rows: number,
	) => Effect.Effect<PtyResizeResult, SandboxProxyError>;
	readonly signal: (signal: ProcessSignal) => Effect.Effect<boolean, SandboxProxyError>;
	readonly close: (force?: boolean) => Effect.Effect<boolean, SandboxProxyError>;
	readonly waitExit: Effect.Effect<PtyExitEvent, SandboxProxyError>;
}

interface SandboxProxyClientService {
	readonly serverInfo: ToolsProxyHelloAck;
	readonly readFile: (
		params: FsReadParams,
		options?: RpcCallOptions,
	) => Effect.Effect<
		{ readonly meta: FsReadResult; readonly bytes: Uint8Array<ArrayBuffer> },
		SandboxProxyError
	>;
	readonly writeFile: (
		params: FsWriteParams,
		body: Uint8Array,
		options?: RpcCallOptions,
	) => Effect.Effect<FsWriteResult, SandboxProxyError>;
	readonly stat: (
		params: FsStatParams,
		options?: RpcCallOptions,
	) => Effect.Effect<FsStatResult, SandboxProxyError>;
	readonly listDir: (
		params: FsListParams,
		options?: RpcCallOptions,
	) => Effect.Effect<FsListResult, SandboxProxyError>;
	readonly watch: (
		params: FsWatchParams,
		options?: RpcCallOptions,
	) => Effect.Effect<SandboxProxyWatchHandle, SandboxProxyError, Scope.Scope>;
	readonly unwatch: (
		watchId: string,
		options?: RpcCallOptions,
	) => Effect.Effect<FsUnwatchResult, SandboxProxyError>;
	readonly exec: (
		params: ProcExecParams,
		options?: RpcCallOptions & { readonly autoGrantCredit?: boolean },
	) => Effect.Effect<SandboxProxyProcessHandle, SandboxProxyError, Scope.Scope>;
	readonly signalProcess: (
		params: ProcSignalParams,
		options?: RpcCallOptions,
	) => Effect.Effect<ProcSignalResult, SandboxProxyError>;
	readonly openPty: (
		params: PtyOpenParams,
		options?: RpcCallOptions & { readonly autoGrantCredit?: boolean },
	) => Effect.Effect<SandboxProxyPtyHandle, SandboxProxyError, Scope.Scope>;
	readonly resizePty: (
		params: PtyResizeParams,
		options?: RpcCallOptions,
	) => Effect.Effect<PtyResizeResult, SandboxProxyError>;
	readonly signalPty: (
		params: PtySignalParams,
		options?: RpcCallOptions,
	) => Effect.Effect<PtySignalResult, SandboxProxyError>;
	readonly closePty: (
		params: PtyCloseParams,
		options?: RpcCallOptions,
	) => Effect.Effect<PtyCloseResult, SandboxProxyError>;
	readonly cancel: (requestId: string, reason?: string) => Effect.Effect<void, SandboxProxyError>;
	readonly events: () => Stream.Stream<ToolsProxyEventHeader>;
	readonly close: (reason?: string, code?: ToolsProxyErrorCode) => Effect.Effect<void>;
}

interface SandboxProxyClientConfig {
	readonly transport: SandboxProxyTransport;
	readonly authToken: string;
	readonly clientName?: string;
	readonly clientVersion?: string;
	readonly protocolVersion?: number;
	readonly minVersion?: number;
	readonly maxVersion?: number;
	readonly maxFrameBytes?: number;
	readonly defaultStreamWindowBytes?: number;
	readonly defaultStreamWindowChunks?: number;
	readonly handshakeTimeout?: Duration.Input;
}

interface ServerRequestContext {
	readonly requestId: string;
	readonly signal: AbortSignal;
}

interface ServerWatchEventData {
	readonly kind: FsWatchEventKind;
	readonly path: string;
	readonly previousPath?: string;
	readonly atMs?: number;
}

interface ServerWatchHandle {
	readonly watchId: string;
	readonly events: Stream.Stream<ServerWatchEventData, SandboxProxyError>;
	readonly close: Effect.Effect<void>;
}

export interface ServerProcHandle {
	readonly pid: number;
	readonly stdoutStreamId?: string;
	readonly stderrStreamId?: string;
	readonly stdinStreamId?: string;
	readonly stdout: Stream.Stream<Uint8Array, SandboxProxyError>;
	readonly stderr?: Stream.Stream<Uint8Array, SandboxProxyError>;
	readonly writeStdin?: (chunk: Uint8Array, eof: boolean) => Effect.Effect<void, SandboxProxyError>;
	readonly waitExit: Effect.Effect<
		{
			readonly exitCode: number | null;
			readonly signal: string | null;
			readonly timedOut: boolean;
			readonly durationMs: number;
		},
		SandboxProxyError
	>;
	readonly signal?: (signal: ProcessSignal) => Effect.Effect<boolean, SandboxProxyError>;
	readonly close?: Effect.Effect<void>;
}

interface ServerPtyHandle {
	readonly ptyId: string;
	readonly pid: number;
	readonly outputStreamId?: string;
	readonly inputStreamId?: string;
	readonly output: Stream.Stream<Uint8Array, SandboxProxyError>;
	readonly writeInput: (chunk: Uint8Array, eof: boolean) => Effect.Effect<void, SandboxProxyError>;
	readonly resize: (
		cols: number,
		rows: number,
	) => Effect.Effect<PtyResizeResult, SandboxProxyError>;
	readonly signal: (signal: ProcessSignal) => Effect.Effect<boolean, SandboxProxyError>;
	readonly close: (force?: boolean) => Effect.Effect<boolean, SandboxProxyError>;
	readonly waitExit: Effect.Effect<
		{
			readonly exitCode: number | null;
			readonly signal: string | null;
			readonly durationMs: number;
		},
		SandboxProxyError
	>;
}

export interface SandboxProxyBackend {
	readonly fsRead?: (
		params: FsReadParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<
		{ readonly result: FsReadResult; readonly body: Uint8Array },
		SandboxProxyError
	>;
	readonly fsWrite?: (
		params: FsWriteParams,
		body: Uint8Array,
		ctx: ServerRequestContext,
	) => Effect.Effect<FsWriteResult, SandboxProxyError>;
	readonly fsStat?: (
		params: FsStatParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<FsStatResult, SandboxProxyError>;
	readonly fsList?: (
		params: FsListParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<FsListResult, SandboxProxyError>;
	readonly fsWatch?: (
		params: FsWatchParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<ServerWatchHandle, SandboxProxyError>;
	readonly fsUnwatch?: (
		params: FsUnwatchParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<FsUnwatchResult, SandboxProxyError>;
	readonly procExec?: (
		params: ProcExecParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<ServerProcHandle, SandboxProxyError>;
	readonly procSignal?: (
		params: ProcSignalParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<ProcSignalResult, SandboxProxyError>;
	readonly ptyOpen?: (
		params: PtyOpenParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<ServerPtyHandle, SandboxProxyError>;
	readonly ptyResize?: (
		params: PtyResizeParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<PtyResizeResult, SandboxProxyError>;
	readonly ptySignal?: (
		params: PtySignalParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<PtySignalResult, SandboxProxyError>;
	readonly ptyClose?: (
		params: PtyCloseParams,
		ctx: ServerRequestContext,
	) => Effect.Effect<PtyCloseResult, SandboxProxyError>;
}

interface SandboxProxyServerConfig {
	readonly authorize?: (method: string) => Effect.Effect<boolean>;
	readonly permits: (method: string) => boolean;
	readonly transport: SandboxProxyTransport;
	readonly authToken: string;
	readonly workspaceRoot: string;
	readonly backend: SandboxProxyBackend;
	readonly serverName?: string;
	readonly serverVersion?: string;
	readonly minVersion?: number;
	readonly maxVersion?: number;
	readonly maxFrameBytes?: number;
	readonly defaultStreamWindowBytes?: number;
	readonly defaultStreamWindowChunks?: number;
	readonly capabilities?: {
		readonly pty: boolean;
		readonly watch: boolean;
	};
	readonly handshakeTimeout?: Duration.Input;
}

interface SandboxProxyServerHandle {
	readonly negotiated: {
		readonly protocolVersion: number;
		readonly maxFrameBytes: number;
		readonly defaultStreamWindowBytes: number;
		readonly defaultStreamWindowChunks: number;
		readonly clientName: string;
		readonly clientVersion: string;
	};
	readonly waitClosed: Effect.Effect<void>;
	readonly close: (reason?: string, code?: ToolsProxyErrorCode) => Effect.Effect<void>;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

function mapToolsProxyCode(code: ToolsProxyErrorCode): SandboxProxyError["code"] {
	switch (code) {
		case "unauthorized":
			return "auth_failed";
		case "unsupported_version":
			return "version_mismatch";
		case "window_exceeded":
			return "window_exceeded";
		case "timeout":
			return "timeout";
		case "cancelled":
			return "aborted";
		case "protocol_error":
		case "too_large":
			return "frame_error";
		default:
			return "command_failed";
	}
}

function mapProtocolError(error: unknown): SandboxProxyError {
	if (error instanceof SandboxProxyError) return error;
	if (error instanceof ToolsProxyProtocolError) {
		return new SandboxProxyError({
			code: mapToolsProxyCode(error.code),
			message: error.message,
		});
	}
	if (error instanceof ProtocolFrameError) {
		return new SandboxProxyError({
			code: "frame_error",
			message: error.message,
		});
	}
	return new SandboxProxyError({
		code: "frame_error",
		message: error instanceof Error ? error.message : String(error),
	});
}

function sandboxErrorToWirePayload(error: SandboxProxyError): ToolsProxyErrorPayload {
	const code: ToolsProxyErrorCode =
		error.code === "auth_failed"
			? "unauthorized"
			: error.code === "version_mismatch"
				? "unsupported_version"
				: error.code === "window_exceeded"
					? "window_exceeded"
					: error.code === "timeout"
						? "timeout"
						: error.code === "aborted"
							? "cancelled"
							: error.code === "frame_error"
								? "protocol_error"
								: "io_error";
	return {
		code,
		message: error.message.length > 0 ? error.message : code,
		retryable: error.code === "timeout",
	};
}

function encodeFrameEffect(
	frame: ToolsProxyFrame,
	maxFrameBytes: number,
): Effect.Effect<Uint8Array<ArrayBuffer>, SandboxProxyError> {
	return Effect.try({
		try: () => toOwnedBytes(encodeToolsProxyFrame(frame, maxFrameBytes)),
		catch: mapProtocolError,
	});
}

export function createDuplexTransportPair(options?: {
	readonly capacity?: number;
}): Effect.Effect<
	{ readonly client: SandboxProxyTransport; readonly server: SandboxProxyTransport },
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const capacity = options?.capacity ?? 256;
		const clientToServer = yield* Queue.bounded<
			Uint8Array<ArrayBuffer>,
			Cause.Done | SandboxProxyError
		>(capacity);
		const serverToClient = yield* Queue.bounded<
			Uint8Array<ArrayBuffer>,
			Cause.Done | SandboxProxyError
		>(capacity);
		let closed = false;

		const closeBoth = Effect.uninterruptible(
			Effect.gen(function* () {
				if (closed) return;
				closed = true;
				yield* Queue.end(clientToServer);
				yield* Queue.end(serverToClient);
			}),
		);

		yield* Scope.addFinalizer(yield* Scope.Scope, closeBoth);

		const makeSide = (
			inQueue: Queue.Queue<Uint8Array<ArrayBuffer>, Cause.Done | SandboxProxyError>,
			outQueue: Queue.Queue<Uint8Array<ArrayBuffer>, Cause.Done | SandboxProxyError>,
		): SandboxProxyTransport => ({
			incoming: Stream.fromQueue(inQueue),
			send: (bytes) =>
				Effect.gen(function* () {
					if (closed) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: "disconnected",
								message: "Sandbox proxy transport is closed",
							}),
						);
					}
					const accepted = yield* Queue.offer(outQueue, toOwnedBytes(bytes));
					if (!accepted) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: "disconnected",
								message: "Sandbox proxy peer closed transport",
							}),
						);
					}
				}),
			close: closeBoth,
		});

		return {
			client: makeSide(serverToClient, clientToServer),
			server: makeSide(clientToServer, serverToClient),
		};
	});
}

export function createStreamTransport(options: {
	readonly readable: ReadableStream<Uint8Array>;
	readonly write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void> | void;
	readonly close?: () => Promise<void> | void;
}): SandboxProxyTransport {
	let closed = false;
	const incoming = Stream.fromReadableStream({
		evaluate: () => options.readable,
		onError: (error) =>
			new SandboxProxyError({
				code: "disconnected",
				message: error instanceof Error ? error.message : String(error),
			}),
	}).pipe(Stream.map(toOwnedBytes));

	return {
		incoming,
		send: (bytes) =>
			Effect.gen(function* () {
				if (closed) {
					return yield* Effect.fail(
						new SandboxProxyError({
							code: "disconnected",
							message: "Sandbox proxy stream transport is closed",
						}),
					);
				}
				yield* Effect.tryPromise({
					try: async () => {
						await options.write(bytes);
					},
					catch: (error) =>
						new SandboxProxyError({
							code: "disconnected",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			}),
		close: Effect.uninterruptible(
			Effect.gen(function* () {
				if (closed) return;
				closed = true;
				if (options.close) {
					yield* Effect.ignore(
						Effect.tryPromise({
							try: async () => {
								await options.close?.();
							},
							catch: () => undefined,
						}),
					);
				}
			}),
		),
	};
}

interface InboundStreamState {
	readonly requestId: string;
	readonly streamId: string;
	window: StreamWindowState;
	readonly autoGrantCredit: boolean;
	readonly queue: Queue.Queue<Uint8Array<ArrayBuffer>, Cause.Done | SandboxProxyError>;
	settled: boolean;
}

interface OutboundStreamState {
	readonly requestId: string;
	readonly streamId: string;
	window: StreamWindowState;
	readonly waiters: Deferred.Deferred<void, SandboxProxyError>[];
	closed: boolean;
}

interface PendingRpcEntry {
	readonly deferred: Deferred.Deferred<
		{ readonly header: ToolsProxyResponseHeader; readonly body?: Uint8Array<ArrayBuffer> },
		SandboxProxyError
	>;
	readonly onResponse?: (header: ToolsProxyResponseHeader) => Effect.Effect<void>;
}

interface DecodedFrameStream {
	readonly frames: Stream.Stream<ToolsProxyFrame, SandboxProxyError>;
}

function decodeTransportFrames(
	transport: SandboxProxyTransport,
	maxFrameBytes: number,
): DecodedFrameStream {
	const frames = Stream.suspend(() => {
		const decoder = new FrameDecoder(maxFrameBytes);
		return Stream.callback<ToolsProxyFrame, SandboxProxyError>((queue) =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					Stream.runForEach(transport.incoming, (chunk) =>
						Effect.try({
							try: () => {
								decoder.push(chunk, (payload) => {
									const frame = decodeToolsProxyPayload(payload, maxFrameBytes);
									Queue.offerUnsafe(queue, frame);
								});
							},
							catch: mapProtocolError,
						}),
					),
				);
				if (Exit.isFailure(exit)) {
					const failure = Cause.squash(exit.cause);
					Queue.failCauseUnsafe(queue, Cause.fail(mapProtocolError(failure)));
					return;
				}
				const eofCheck = yield* Effect.exit(
					Effect.try({
						try: () => {
							decoder.finish();
						},
						catch: mapProtocolError,
					}),
				);
				if (Exit.isFailure(eofCheck)) {
					const failure = Cause.squash(eofCheck.cause);
					Queue.failCauseUnsafe(queue, Cause.fail(mapProtocolError(failure)));
					return;
				}
				Queue.endUnsafe(queue);
			}),
		);
	});
	return { frames };
}

function sendStreamDataOverWire(options: {
	readonly outbound: Map<string, OutboundStreamState>;
	readonly streamId: string;
	readonly chunk: Uint8Array;
	readonly writeOptions: StreamWriteOptions | undefined;
	readonly sendFrame: (frame: ToolsProxyFrame) => Effect.Effect<void, SandboxProxyError>;
	readonly getClosedError: () => SandboxProxyError | undefined;
}): Effect.Effect<void, SandboxProxyError> {
	return Effect.gen(function* () {
		const entry = options.outbound.get(options.streamId);
		if (!entry || entry.closed) {
			return yield* Effect.fail(
				options.getClosedError() ??
					new SandboxProxyError({
						code: "disconnected",
						message: `Outbound stream "${options.streamId}" is not open`,
					}),
			);
		}

		const eof = options.writeOptions?.eof ?? false;
		const waitForCredit = options.writeOptions?.waitForCredit ?? true;
		const noSplit = options.writeOptions?.noSplit ?? false;
		const signal = options.writeOptions?.signal;

		const partSize = Math.min(TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES, entry.window.maxWindowBytes);
		if (noSplit && options.chunk.byteLength > partSize) {
			return yield* Effect.fail(
				new SandboxProxyError({
					code: "window_exceeded",
					message: `Stream chunk ${options.chunk.byteLength} exceeds maximum ${partSize}`,
				}),
			);
		}

		const bytes = toOwnedBytes(options.chunk);
		const count = Math.max(1, Math.ceil(bytes.byteLength / partSize));
		for (let i = 0; i < count; i++) {
			const part = bytes.subarray(i * partSize, (i + 1) * partSize);
			const partEof = eof && i === count - 1;

			while (true) {
				const closedErr = options.getClosedError();
				if (closedErr) return yield* Effect.fail(closedErr);
				if (signal?.aborted) {
					return yield* Effect.fail(
						new SandboxProxyError({
							code: "aborted",
							message: "Stream write aborted by caller",
						}),
					);
				}
				if (entry.closed) {
					return yield* Effect.fail(
						new SandboxProxyError({
							code: "disconnected",
							message: `Outbound stream "${options.streamId}" closed`,
						}),
					);
				}

				const step = consumeStreamWindowSend(
					entry.window,
					entry.window.nextSeq,
					part.byteLength,
					partEof,
				);
				if (step.ok) {
					const seq = entry.window.nextSeq;
					entry.window = step.state;
					if (partEof) {
						entry.closed = true;
						options.outbound.delete(options.streamId);
					}
					yield* options.sendFrame({
						_tag: "StreamData",
						header: {
							requestId: entry.requestId,
							streamId: entry.streamId,
							seq,
							eof: partEof,
						},
						body: part,
					});
					break;
				}

				if (step.code === "window_exceeded" && waitForCredit) {
					const waiter = yield* Deferred.make<void, SandboxProxyError>();
					entry.waiters.push(waiter);
					const waitEffect = Deferred.await(waiter);
					if (options.writeOptions?.timeout !== undefined) {
						const timed = yield* Effect.timeoutOption(
							waitEffect,
							Duration.fromInputUnsafe(options.writeOptions.timeout),
						);
						if (Option.isNone(timed)) {
							const idx = entry.waiters.indexOf(waiter);
							if (idx >= 0) entry.waiters.splice(idx, 1);
							return yield* Effect.fail(
								new SandboxProxyError({
									code: "timeout",
									message: `Timed out waiting for credit on stream "${options.streamId}"`,
								}),
							);
						}
					} else {
						yield* waitEffect;
					}
					continue;
				}

				return yield* Effect.fail(
					new SandboxProxyError({
						code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
						message: step.message,
					}),
				);
			}
		}
	});
}

function wakeOutboundWaiters(
	entry: OutboundStreamState,
	error?: SandboxProxyError,
): Effect.Effect<void> {
	return Effect.uninterruptible(
		Effect.gen(function* () {
			const pending = entry.waiters.splice(0, entry.waiters.length);
			for (const waiter of pending) {
				if (error) {
					yield* Deferred.fail(waiter, error);
				} else {
					yield* Deferred.succeed(waiter, undefined);
				}
			}
		}),
	);
}

export function connectSandboxProxy(
	config: SandboxProxyClientConfig,
): Effect.Effect<SandboxProxyClientService, SandboxProxyError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const minVersion = config.minVersion ?? TOOLS_PROXY_MIN_VERSION;
			const maxVersion = config.maxVersion ?? TOOLS_PROXY_MAX_VERSION;
			const requestedVersion = config.protocolVersion ?? TOOLS_PROXY_PROTOCOL_VERSION;
			const localMaxFrameBytes = config.maxFrameBytes ?? TOOLS_PROXY_MAX_FRAME_BYTES;
			const localWindowBytes =
				config.defaultStreamWindowBytes ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES;
			const localWindowChunks =
				config.defaultStreamWindowChunks ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS;

			const writeSem = yield* Semaphore.make(1);
			let negotiatedMaxFrameBytes = localMaxFrameBytes;
			let closedError: SandboxProxyError | undefined;
			let nextRequestCounter = 0;

			const pendingRpcs = new Map<string, PendingRpcEntry>();
			const inboundStreams = new Map<string, InboundStreamState>();
			const outboundStreams = new Map<string, OutboundStreamState>();
			const watchQueues = new Map<
				string,
				Queue.Queue<FsWatchEvent, Cause.Done | SandboxProxyError>
			>();
			const procExitWaiters = new Map<
				string,
				Deferred.Deferred<ProcExitEvent, SandboxProxyError>
			>();
			const ptyExitWaiters = new Map<string, Deferred.Deferred<PtyExitEvent, SandboxProxyError>>();
			const eventPubSub = yield* PubSub.sliding<ToolsProxyEventHeader>(256);
			const handshakeDeferred = yield* Deferred.make<ToolsProxyHelloAck, SandboxProxyError>();

			const sendFrame = (frame: ToolsProxyFrame): Effect.Effect<void, SandboxProxyError> =>
				writeSem.withPermit(
					Effect.gen(function* () {
						if (closedError && frame._tag !== "Close") {
							return yield* Effect.fail(closedError);
						}
						const encoded = yield* encodeFrameEffect(frame, negotiatedMaxFrameBytes);
						yield* config.transport.send(encoded);
					}),
				);

			const teardownAll = (
				error: SandboxProxyError,
				sendClose?: {
					readonly code: ToolsProxyErrorCode;
					readonly reason: string;
					readonly clean: boolean;
				},
			): Effect.Effect<void> =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						if (closedError) return;
						closedError = error;

						if (sendClose) {
							yield* Effect.ignore(
								sendFrame({
									_tag: "Close",
									header: {
										code: sendClose.code,
										reason: sendClose.reason,
										clean: sendClose.clean,
									},
								}),
							);
						}

						yield* Deferred.fail(handshakeDeferred, error);

						for (const [id, entry] of pendingRpcs.entries()) {
							pendingRpcs.delete(id);
							yield* Deferred.fail(entry.deferred, error);
						}
						for (const [id, deferred] of procExitWaiters.entries()) {
							procExitWaiters.delete(id);
							yield* Deferred.fail(deferred, error);
						}
						for (const [id, deferred] of ptyExitWaiters.entries()) {
							ptyExitWaiters.delete(id);
							yield* Deferred.fail(deferred, error);
						}
						for (const [id, stream] of inboundStreams.entries()) {
							inboundStreams.delete(id);
							if (!stream.settled) {
								stream.settled = true;
								yield* Queue.failCause(stream.queue, Cause.fail(error));
							}
						}
						for (const [id, stream] of outboundStreams.entries()) {
							outboundStreams.delete(id);
							stream.closed = true;
							yield* wakeOutboundWaiters(stream, error);
						}
						for (const [id, queue] of watchQueues.entries()) {
							watchQueues.delete(id);
							yield* Queue.failCause(queue, Cause.fail(error));
						}

						yield* PubSub.shutdown(eventPubSub);
						yield* Effect.ignore(config.transport.close);
					}),
				);

			let handshakeCompleted = false;

			const handleFrame = (frame: ToolsProxyFrame): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (!handshakeCompleted) {
						if (frame._tag === "Close") {
							const err = new SandboxProxyError({
								code: mapToolsProxyCode(frame.header.code),
								message: frame.header.reason || `Tools proxy closed (${frame.header.code})`,
							});
							yield* teardownAll(err);
							return;
						}
						if (frame._tag !== "HelloAck") {
							const err = new SandboxProxyError({
								code: "frame_error",
								message: `Expected HelloAck as first server frame, received ${frame._tag}`,
							});
							yield* teardownAll(err, {
								code: "protocol_error",
								reason: err.message,
								clean: false,
							});
							return;
						}
						if (
							frame.header.protocolVersion < minVersion ||
							frame.header.protocolVersion > maxVersion
						) {
							const err = new SandboxProxyError({
								code: "version_mismatch",
								message: `Server negotiated version ${frame.header.protocolVersion} outside ${minVersion}..${maxVersion}`,
							});
							yield* teardownAll(err, {
								code: "unsupported_version",
								reason: err.message,
								clean: false,
							});
							return;
						}
						handshakeCompleted = true;
						negotiatedMaxFrameBytes = Math.min(localMaxFrameBytes, frame.header.maxFrameBytes);
						yield* Deferred.succeed(handshakeDeferred, frame.header);
						return;
					}

					switch (frame._tag) {
						case "Response": {
							const pending = pendingRpcs.get(frame.header.requestId);
							if (pending) {
								pendingRpcs.delete(frame.header.requestId);
								if (pending.onResponse) {
									yield* pending.onResponse(frame.header);
								}
								yield* Deferred.succeed(pending.deferred, {
									header: frame.header,
									...(frame.body !== undefined ? { body: toOwnedBytes(frame.body) } : {}),
								});
							}
							return;
						}

						case "StreamData": {
							const entry = inboundStreams.get(frame.header.streamId);
							if (!entry) {
								const err = new SandboxProxyError({
									code: "frame_error",
									message: `Received StreamData for unknown stream "${frame.header.streamId}"`,
								});
								yield* teardownAll(err, {
									code: "protocol_error",
									reason: err.message,
									clean: false,
								});
								return;
							}
							const step = consumeStreamWindowSend(
								entry.window,
								frame.header.seq,
								frame.body.byteLength,
								frame.header.eof,
							);
							if (!step.ok) {
								const err = new SandboxProxyError({
									code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
									message: step.message,
								});
								yield* teardownAll(err, {
									code: step.code,
									reason: step.message,
									clean: false,
								});
								return;
							}
							entry.window = step.state;
							if (frame.body.byteLength > 0) {
								yield* Queue.offer(entry.queue, toOwnedBytes(frame.body));
							}
							if (frame.header.eof) {
								entry.settled = true;
								inboundStreams.delete(frame.header.streamId);
								yield* Queue.end(entry.queue);
							}
							return;
						}

						case "StreamCredit": {
							const entry = outboundStreams.get(frame.header.streamId);
							if (!entry) return;
							const step = applyStreamWindowCredit(
								entry.window,
								frame.header.grantBytes,
								frame.header.grantChunks,
							);
							if (!step.ok) {
								const err = new SandboxProxyError({
									code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
									message: step.message,
								});
								yield* teardownAll(err, {
									code: step.code,
									reason: step.message,
									clean: false,
								});
								return;
							}
							entry.window = step.state;
							yield* wakeOutboundWaiters(entry);
							return;
						}

						case "Event": {
							yield* PubSub.publish(eventPubSub, frame.header);
							switch (frame.header.event) {
								case "fs.watch.event": {
									const q = watchQueues.get(frame.header.watchId);
									if (q) {
										yield* Queue.offer(q, frame.header);
									}
									return;
								}
								case "proc.exit": {
									const waiter = procExitWaiters.get(frame.header.requestId);
									if (waiter) {
										procExitWaiters.delete(frame.header.requestId);
										yield* Deferred.succeed(waiter, frame.header);
									}
									return;
								}
								case "pty.exit": {
									const waiter = ptyExitWaiters.get(frame.header.ptyId);
									if (waiter) {
										ptyExitWaiters.delete(frame.header.ptyId);
										yield* Deferred.succeed(waiter, frame.header);
									}
									return;
								}
							}
							return;
						}

						case "Close": {
							const err = new SandboxProxyError({
								code: frame.header.clean ? "disconnected" : mapToolsProxyCode(frame.header.code),
								message: frame.header.reason || `Tools proxy closed (${frame.header.code})`,
							});
							yield* teardownAll(err);
							return;
						}

						case "Hello":
						case "HelloAck":
						case "Request":
						case "Cancel": {
							const err = new SandboxProxyError({
								code: "frame_error",
								message: `Unexpected ${frame._tag} frame from tools proxy server`,
							});
							yield* teardownAll(err, {
								code: "protocol_error",
								reason: err.message,
								clean: false,
							});
							return;
						}
					}
				});

			const { frames } = decodeTransportFrames(config.transport, localMaxFrameBytes);
			const readerFiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					const runExit = yield* Effect.exit(
						Stream.runForEach(frames, (frame) => handleFrame(frame)),
					);
					if (Exit.isFailure(runExit)) {
						const err = mapProtocolError(Cause.squash(runExit.cause));
						yield* teardownAll(err);
						return;
					}
					yield* teardownAll(
						new SandboxProxyError({
							code: "disconnected",
							message: "Tools proxy connection closed",
						}),
					);
				}),
			);

			const hello: ToolsProxyHello = {
				protocolVersion: requestedVersion,
				authToken: config.authToken,
				clientName: config.clientName ?? "hudson-runner",
				clientVersion: config.clientVersion ?? "1.0.0",
				maxFrameBytes: localMaxFrameBytes,
				defaultStreamWindowBytes: localWindowBytes,
				defaultStreamWindowChunks: localWindowChunks,
			};

			const sendHelloExit = yield* Effect.exit(sendFrame({ _tag: "Hello", header: hello }));
			if (Exit.isFailure(sendHelloExit)) {
				const err = mapProtocolError(Cause.squash(sendHelloExit.cause));
				yield* teardownAll(err);
				yield* Fiber.interrupt(readerFiber);
				return yield* Effect.fail(err);
			}

			const serverInfo = yield* Effect.gen(function* () {
				const awaitAck = Deferred.await(handshakeDeferred);
				if (config.handshakeTimeout !== undefined) {
					const timed = yield* Effect.timeoutOption(
						awaitAck,
						Duration.fromInputUnsafe(config.handshakeTimeout),
					);
					if (Option.isNone(timed)) {
						const err = new SandboxProxyError({
							code: "timeout",
							message: "Tools proxy handshake timed out",
						});
						yield* teardownAll(err, {
							code: "timeout",
							reason: err.message,
							clean: false,
						});
						yield* Fiber.interrupt(readerFiber);
						return yield* Effect.fail(err);
					}
					return timed.value;
				}
				return yield* awaitAck;
			}).pipe(
				Effect.onError((cause) =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							yield* teardownAll(mapProtocolError(Cause.squash(cause)));
							yield* Fiber.interrupt(readerFiber);
						}),
					),
				),
			);

			const allocateRequestId = (custom?: string): string => {
				if (custom !== undefined && custom.length > 0) return custom;
				nextRequestCounter += 1;
				return `req_${nextRequestCounter}`;
			};

			const sendCancel = (
				requestId: string,
				reason?: string,
			): Effect.Effect<void, SandboxProxyError> =>
				sendFrame({
					_tag: "Cancel",
					header: {
						requestId,
						...(reason !== undefined ? { reason } : {}),
					},
				});

			const invokeRpc = <TResult>(
				buildHeader: (requestId: string) => ToolsProxyRequestHeader,
				body: Uint8Array | undefined,
				options: RpcCallOptions | undefined,
				hooks?: {
					readonly onBeforeSend?: (requestId: string) => Effect.Effect<void>;
					readonly onResponse?: (
						requestId: string,
						header: ToolsProxyResponseHeader,
					) => Effect.Effect<void>;
				},
			): Effect.Effect<
				{
					readonly requestId: string;
					readonly result: TResult;
					readonly body?: Uint8Array<ArrayBuffer>;
				},
				SandboxProxyError
			> =>
				Effect.gen(function* () {
					if (closedError) return yield* Effect.fail(closedError);
					if (options?.signal?.aborted) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: "aborted",
								message: "RPC call aborted before dispatch",
							}),
						);
					}

					const requestId = allocateRequestId(options?.requestId);
					if (pendingRpcs.has(requestId)) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: "frame_error",
								message: `Duplicate in-flight requestId "${requestId}"`,
							}),
						);
					}

					const deferred = yield* Deferred.make<
						{ readonly header: ToolsProxyResponseHeader; readonly body?: Uint8Array<ArrayBuffer> },
						SandboxProxyError
					>();
					const onResponseHook = hooks?.onResponse;
					pendingRpcs.set(requestId, {
						deferred,
						...(onResponseHook !== undefined
							? { onResponse: (header) => onResponseHook(requestId, header) }
							: {}),
					});
					if (hooks?.onBeforeSend) {
						yield* hooks.onBeforeSend(requestId);
					}

					const abortSignal = options?.signal;
					const onAbort = () => {
						if (pendingRpcs.delete(requestId)) {
							Effect.runFork(
								Effect.all([
									Deferred.fail(
										deferred,
										new SandboxProxyError({
											code: "aborted",
											message: `RPC request "${requestId}" aborted by caller`,
										}),
									),
									Effect.ignore(sendCancel(requestId, "aborted")),
								]),
							);
						}
					};
					if (abortSignal) {
						abortSignal.addEventListener("abort", onAbort, { once: true });
					}

					const cleanupAbort = Effect.sync(() => {
						abortSignal?.removeEventListener("abort", onAbort);
					});

					const header = buildHeader(requestId);
					const sendExit = yield* Effect.exit(
						sendFrame(
							body !== undefined
								? { _tag: "Request", header, body: toOwnedBytes(body) }
								: { _tag: "Request", header },
						),
					);
					if (Exit.isFailure(sendExit)) {
						pendingRpcs.delete(requestId);
						yield* cleanupAbort;
						return yield* Effect.fail(mapProtocolError(Cause.squash(sendExit.cause)));
					}

					const awaitResponse = Deferred.await(deferred).pipe(
						Effect.onInterrupt(() =>
							Effect.uninterruptible(
								Effect.gen(function* () {
									pendingRpcs.delete(requestId);
									yield* Effect.ignore(sendCancel(requestId, "interrupted"));
								}),
							),
						),
						Effect.ensuring(cleanupAbort),
					);

					let reply: {
						readonly header: ToolsProxyResponseHeader;
						readonly body?: Uint8Array<ArrayBuffer>;
					};
					if (options?.timeout !== undefined) {
						const timed = yield* Effect.timeoutOption(
							awaitResponse,
							Duration.fromInputUnsafe(options.timeout),
						);
						if (Option.isNone(timed)) {
							pendingRpcs.delete(requestId);
							yield* Effect.ignore(sendCancel(requestId, "timeout"));
							return yield* Effect.fail(
								new SandboxProxyError({
									code: "timeout",
									message: `RPC request "${requestId}" timed out`,
								}),
							);
						}
						reply = timed.value;
					} else {
						reply = yield* awaitResponse;
					}

					if (!reply.header.ok) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: mapToolsProxyCode(reply.header.error.code),
								message: `${reply.header.error.code}: ${reply.header.error.message}`,
							}),
						);
					}

					return {
						requestId,
						result: reply.header.result as TResult,
						...(reply.body !== undefined ? { body: reply.body } : {}),
					};
				});

			const registerInboundStream = (
				requestId: string,
				streamId: string,
				windowBytes: number,
				windowChunks: number,
				autoGrantCredit: boolean,
			): Effect.Effect<Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError>> =>
				Effect.gen(function* () {
					const queue = yield* Queue.bounded<
						Uint8Array<ArrayBuffer>,
						Cause.Done | SandboxProxyError
					>(Math.max(windowChunks + 4, 16));
					const state: InboundStreamState = {
						requestId,
						streamId,
						window: createStreamWindow(streamId, windowBytes, windowChunks),
						autoGrantCredit,
						queue,
						settled: false,
					};
					inboundStreams.set(streamId, state);

					return Stream.fromQueue(queue).pipe(
						Stream.tap((chunk) =>
							autoGrantCredit
								? grantInboundStreamCredit(streamId, chunk.byteLength, 1)
								: Effect.void,
						),
					);
				});

			const grantInboundStreamCredit = (
				streamId: string,
				grantBytes: number,
				grantChunks: number,
			): Effect.Effect<void, SandboxProxyError> =>
				Effect.gen(function* () {
					const entry = inboundStreams.get(streamId);
					if (!entry || entry.settled) return;
					const step = applyStreamWindowCredit(entry.window, grantBytes, grantChunks);
					if (!step.ok) {
						return yield* Effect.fail(
							new SandboxProxyError({
								code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
								message: step.message,
							}),
						);
					}
					entry.window = step.state;
					yield* sendFrame({
						_tag: "StreamCredit",
						header: {
							requestId: entry.requestId,
							streamId,
							grantBytes,
							grantChunks,
						},
					});
				});

			const registerOutboundStream = (
				requestId: string,
				streamId: string,
				windowBytes: number,
				windowChunks: number,
			): void => {
				outboundStreams.set(streamId, {
					requestId,
					streamId,
					window: createStreamWindow(streamId, windowBytes, windowChunks),
					waiters: [],
					closed: false,
				});
			};

			const client: SandboxProxyClientService = {
				serverInfo,

				readFile: (params, options) =>
					invokeRpc<FsReadResult>(
						(requestId) => ({ requestId, method: "fs.read", params }),
						undefined,
						options,
					).pipe(
						Effect.map((res) => ({
							meta: res.result,
							bytes: res.body ?? new Uint8Array(0),
						})),
					),

				writeFile: (params, body, options) =>
					invokeRpc<FsWriteResult>(
						(requestId) => ({ requestId, method: "fs.write", params }),
						body,
						options,
					).pipe(Effect.map((res) => res.result)),

				stat: (params, options) =>
					invokeRpc<FsStatResult>(
						(requestId) => ({ requestId, method: "fs.stat", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				listDir: (params, options) =>
					invokeRpc<FsListResult>(
						(requestId) => ({ requestId, method: "fs.list", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				watch: (params, options) =>
					Effect.gen(function* () {
						const scope = yield* Scope.Scope;
						const queue = yield* Queue.sliding<FsWatchEvent, Cause.Done | SandboxProxyError>(128);
						const res = yield* invokeRpc<FsWatchResult>(
							(requestId) => ({ requestId, method: "fs.watch", params }),
							undefined,
							options,
							{
								onResponse: (_requestId, header) =>
									Effect.sync(() => {
										if (header.ok && "watchId" in header.result) {
											watchQueues.set(header.result.watchId, queue);
										}
									}),
							},
						);
						const watchId = res.result.watchId;

						const unwatch = Effect.gen(function* () {
							watchQueues.delete(watchId);
							yield* Queue.end(queue);
							if (closedError) return false;
							const unwatched = yield* client.unwatch(watchId);
							return unwatched.removed;
						});

						yield* Scope.addFinalizer(scope, Effect.ignore(unwatch));

						return {
							watchId,
							events: Stream.fromQueue(queue),
							unwatch,
						};
					}),

				unwatch: (watchId, options) =>
					invokeRpc<FsUnwatchResult>(
						(requestId) => ({ requestId, method: "fs.unwatch", params: { watchId } }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				exec: (params, options) =>
					Effect.gen(function* () {
						const scope = yield* Scope.Scope;
						const exitDeferred = yield* Deferred.make<ProcExitEvent, SandboxProxyError>();
						const autoGrantCredit = options?.autoGrantCredit ?? true;
						const stdoutWindow = params.stdoutWindowBytes ?? serverInfo.defaultStreamWindowBytes;
						const stderrWindow = params.stderrWindowBytes ?? serverInfo.defaultStreamWindowBytes;
						const chunks = serverInfo.defaultStreamWindowChunks;
						let stdoutStream: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError> | undefined;
						let stderrStream: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError> | undefined;

						const res = yield* invokeRpc<ProcExecResult>(
							(requestId) => ({ requestId, method: "proc.exec", params }),
							undefined,
							options,
							{
								onBeforeSend: (requestId) =>
									Effect.sync(() => {
										procExitWaiters.set(requestId, exitDeferred);
									}),
								onResponse: (requestId, header) =>
									Effect.gen(function* () {
										if (!header.ok || !("stdoutStreamId" in header.result)) return;
										// invariant(tools-proxy framing): register inbound/outbound streams synchronously during Response handling before the reader fiber advances to pipelined StreamData frames.
										stdoutStream = yield* registerInboundStream(
											requestId,
											header.result.stdoutStreamId,
											stdoutWindow,
											chunks,
											autoGrantCredit,
										);
										if (header.result.stderrStreamId !== undefined) {
											stderrStream = yield* registerInboundStream(
												requestId,
												header.result.stderrStreamId,
												stderrWindow,
												chunks,
												autoGrantCredit,
											);
										}
										if (header.result.stdinStreamId !== undefined) {
											registerOutboundStream(
												requestId,
												header.result.stdinStreamId,
												serverInfo.defaultStreamWindowBytes,
												chunks,
											);
										}
									}),
							},
						).pipe(
							Effect.onError(() =>
								Effect.sync(() => {
									if (options?.requestId) {
										procExitWaiters.delete(options.requestId);
									}
								}),
							),
						);

						const stdout =
							stdoutStream ??
							(yield* registerInboundStream(
								res.requestId,
								res.result.stdoutStreamId,
								stdoutWindow,
								chunks,
								autoGrantCredit,
							));

						const stderr =
							stderrStream ??
							(res.result.stderrStreamId !== undefined
								? yield* registerInboundStream(
										res.requestId,
										res.result.stderrStreamId,
										stderrWindow,
										chunks,
										autoGrantCredit,
									)
								: undefined);

						if (
							res.result.stdinStreamId !== undefined &&
							!outboundStreams.has(res.result.stdinStreamId)
						) {
							registerOutboundStream(
								res.requestId,
								res.result.stdinStreamId,
								serverInfo.defaultStreamWindowBytes,
								chunks,
							);
						}

						yield* Scope.addFinalizer(
							scope,
							Effect.uninterruptible(
								Effect.gen(function* () {
									const done = yield* Deferred.isDone(exitDeferred);
									if (!done && !closedError) {
										yield* Effect.ignore(sendCancel(res.requestId, "scope_closed"));
									}
									inboundStreams.delete(res.result.stdoutStreamId);
									if (res.result.stderrStreamId !== undefined) {
										inboundStreams.delete(res.result.stderrStreamId);
									}
									if (res.result.stdinStreamId !== undefined) {
										const out = outboundStreams.get(res.result.stdinStreamId);
										outboundStreams.delete(res.result.stdinStreamId);
										if (out) {
											out.closed = true;
											yield* wakeOutboundWaiters(
												out,
												new SandboxProxyError({
													code: "disconnected",
													message: "Process scope closed",
												}),
											);
										}
									}
								}),
							),
						);

						return {
							requestId: res.requestId,
							pid: res.result.pid,
							stdoutStreamId: res.result.stdoutStreamId,
							...(res.result.stderrStreamId !== undefined
								? { stderrStreamId: res.result.stderrStreamId }
								: {}),
							...(res.result.stdinStreamId !== undefined
								? { stdinStreamId: res.result.stdinStreamId }
								: {}),
							stdout,
							...(stderr !== undefined ? { stderr } : {}),
							writeStdin: (chunk, writeOptions) => {
								if (res.result.stdinStreamId === undefined) {
									return Effect.fail(
										new SandboxProxyError({
											code: "command_failed",
											message: `Process "${res.requestId}" was spawned without stdin stream`,
										}),
									);
								}
								return sendStreamDataOverWire({
									outbound: outboundStreams,
									streamId: res.result.stdinStreamId,
									chunk,
									writeOptions,
									sendFrame,
									getClosedError: () => closedError,
								});
							},
							grantCredit: grantInboundStreamCredit,
							signal: (signal) =>
								client
									.signalProcess({ targetRequestId: res.requestId, signal })
									.pipe(Effect.map((reply) => reply.delivered)),
							cancel: (reason) => sendCancel(res.requestId, reason),
							waitExit: Deferred.await(exitDeferred),
						};
					}),

				signalProcess: (params, options) =>
					invokeRpc<ProcSignalResult>(
						(requestId) => ({ requestId, method: "proc.signal", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				openPty: (params, options) =>
					Effect.gen(function* () {
						const scope = yield* Scope.Scope;
						const exitDeferred = yield* Deferred.make<PtyExitEvent, SandboxProxyError>();
						const autoGrantCredit = options?.autoGrantCredit ?? true;
						const outputWindow = params.windowBytes ?? serverInfo.defaultStreamWindowBytes;
						const chunks = serverInfo.defaultStreamWindowChunks;
						let outputStream: Stream.Stream<Uint8Array<ArrayBuffer>, SandboxProxyError> | undefined;

						const res = yield* invokeRpc<PtyOpenResult>(
							(requestId) => ({ requestId, method: "pty.open", params }),
							undefined,
							options,
							{
								onResponse: (requestId, header) =>
									Effect.gen(function* () {
										if (!header.ok || !("ptyId" in header.result)) return;
										ptyExitWaiters.set(header.result.ptyId, exitDeferred);
										outputStream = yield* registerInboundStream(
											requestId,
											header.result.outputStreamId,
											outputWindow,
											chunks,
											autoGrantCredit,
										);
										registerOutboundStream(
											requestId,
											header.result.inputStreamId,
											serverInfo.defaultStreamWindowBytes,
											chunks,
										);
									}),
							},
						);

						const ptyId = res.result.ptyId;
						if (!ptyExitWaiters.has(ptyId)) {
							ptyExitWaiters.set(ptyId, exitDeferred);
						}

						const output =
							outputStream ??
							(yield* registerInboundStream(
								res.requestId,
								res.result.outputStreamId,
								outputWindow,
								chunks,
								autoGrantCredit,
							));
						if (!outboundStreams.has(res.result.inputStreamId)) {
							registerOutboundStream(
								res.requestId,
								res.result.inputStreamId,
								serverInfo.defaultStreamWindowBytes,
								chunks,
							);
						}

						yield* Scope.addFinalizer(
							scope,
							Effect.uninterruptible(
								Effect.gen(function* () {
									const done = yield* Deferred.isDone(exitDeferred);
									if (!done && !closedError) {
										yield* Effect.ignore(client.closePty({ ptyId, force: true }));
									}
									ptyExitWaiters.delete(ptyId);
									inboundStreams.delete(res.result.outputStreamId);
									const out = outboundStreams.get(res.result.inputStreamId);
									outboundStreams.delete(res.result.inputStreamId);
									if (out) {
										out.closed = true;
										yield* wakeOutboundWaiters(
											out,
											new SandboxProxyError({
												code: "disconnected",
												message: "PTY scope closed",
											}),
										);
									}
								}),
							),
						);

						return {
							requestId: res.requestId,
							ptyId,
							pid: res.result.pid,
							outputStreamId: res.result.outputStreamId,
							inputStreamId: res.result.inputStreamId,
							output,
							writeInput: (chunk, writeOptions) =>
								sendStreamDataOverWire({
									outbound: outboundStreams,
									streamId: res.result.inputStreamId,
									chunk,
									writeOptions,
									sendFrame,
									getClosedError: () => closedError,
								}),
							grantCredit: (grantBytes, grantChunks) =>
								grantInboundStreamCredit(res.result.outputStreamId, grantBytes, grantChunks),
							resize: (cols, rows) => client.resizePty({ ptyId, cols, rows }),
							signal: (signal) =>
								client.signalPty({ ptyId, signal }).pipe(Effect.map((reply) => reply.delivered)),
							close: (force) =>
								client
									.closePty({ ptyId, ...(force !== undefined ? { force } : {}) })
									.pipe(Effect.map((reply) => reply.closed)),
							waitExit: Deferred.await(exitDeferred),
						};
					}),

				resizePty: (params, options) =>
					invokeRpc<PtyResizeResult>(
						(requestId) => ({ requestId, method: "pty.resize", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				signalPty: (params, options) =>
					invokeRpc<PtySignalResult>(
						(requestId) => ({ requestId, method: "pty.signal", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				closePty: (params, options) =>
					invokeRpc<PtyCloseResult>(
						(requestId) => ({ requestId, method: "pty.close", params }),
						undefined,
						options,
					).pipe(Effect.map((res) => res.result)),

				cancel: sendCancel,

				events: () => Stream.fromPubSub(eventPubSub),

				close: (reason = "client_close", code: ToolsProxyErrorCode = "cancelled") =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							yield* teardownAll(
								new SandboxProxyError({
									code: "disconnected",
									message: reason,
								}),
								{ code, reason, clean: true },
							);
							yield* Fiber.interrupt(readerFiber);
						}),
					),
			};

			return { client, teardownAll, readerFiber };
		}),
		({ teardownAll, readerFiber }) =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					yield* teardownAll(
						new SandboxProxyError({
							code: "disconnected",
							message: "Sandbox proxy scope released",
						}),
						{ code: "cancelled", reason: "scope_closed", clean: true },
					);
					yield* Fiber.interrupt(readerFiber);
				}),
			),
	).pipe(Effect.map(({ client }) => client));
}

export function serveSandboxProxy(
	config: SandboxProxyServerConfig,
): Effect.Effect<SandboxProxyServerHandle, SandboxProxyError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const serverScope = yield* Scope.Scope;
			const localMaxFrameBytes = config.maxFrameBytes ?? TOOLS_PROXY_MAX_FRAME_BYTES;
			const writeSem = yield* Semaphore.make(1);
			let negotiatedMaxFrameBytes = localMaxFrameBytes;
			let negotiatedWindowBytes =
				config.defaultStreamWindowBytes ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES;
			let negotiatedWindowChunks =
				config.defaultStreamWindowChunks ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS;
			let closedError: SandboxProxyError | undefined;
			let streamCounter = 0;

			const activeRequests = new Map<
				string,
				{
					readonly abort: AbortController;
					readonly fiber: Fiber.Fiber<void, never>;
				}
			>();
			const activeWatches = new Map<
				string,
				{
					readonly handle: ServerWatchHandle;
					readonly fiber: Fiber.Fiber<void, never>;
				}
			>();
			const activeProcs = new Map<string, ServerProcHandle>();
			const activePtys = new Map<string, ServerPtyHandle>();
			const boundMethods = new Set<string>();
			const revoked = () => Array.from(boundMethods).some((method) => !config.permits(method));
			const revokedError = () =>
				new SandboxProxyError({
					code: "auth_failed",
					message: "The sandbox principal was revoked.",
				});
			const inboundSinks = new Map<
				string,
				{
					readonly requestId: string;
					window: StreamWindowState;
					readonly write: (
						chunk: Uint8Array,
						eof: boolean,
					) => Effect.Effect<void, SandboxProxyError>;
				}
			>();
			const closedInboundStreamIds = new Set<string>();
			const markInboundStreamClosed = (streamId: string): void => {
				inboundSinks.delete(streamId);
				closedInboundStreamIds.add(streamId);
				if (closedInboundStreamIds.size > 256) {
					const oldest = closedInboundStreamIds.values().next().value;
					if (oldest !== undefined) closedInboundStreamIds.delete(oldest);
				}
			};
			const outboundStreams = new Map<string, OutboundStreamState>();
			const handshakeDeferred = yield* Deferred.make<
				SandboxProxyServerHandle["negotiated"],
				SandboxProxyError
			>();
			const closedDeferred = yield* Deferred.make<void>();

			const sendFrame = (frame: ToolsProxyFrame): Effect.Effect<void, SandboxProxyError> =>
				writeSem.withPermit(
					Effect.gen(function* () {
						if (closedError && frame._tag !== "Close") {
							return yield* Effect.fail(closedError);
						}
						if (frame._tag !== "Close" && revoked()) return yield* revokedError();
						const encoded = yield* encodeFrameEffect(frame, negotiatedMaxFrameBytes);
						yield* config.transport.send(encoded);
					}),
				);

			const teardownAll = (
				error: SandboxProxyError,
				sendClose?: {
					readonly code: ToolsProxyErrorCode;
					readonly reason: string;
					readonly clean: boolean;
				},
			): Effect.Effect<void> =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						if (closedError) return;
						closedError = error;

						if (sendClose) {
							yield* Effect.ignore(
								sendFrame({
									_tag: "Close",
									header: {
										code: sendClose.code,
										reason: sendClose.reason,
										clean: sendClose.clean,
									},
								}),
							);
						}

						yield* Deferred.fail(handshakeDeferred, error);

						for (const [reqId, req] of activeRequests.entries()) {
							activeRequests.delete(reqId);
							req.abort.abort();
							yield* Fiber.interrupt(req.fiber);
						}
						for (const [watchId, entry] of activeWatches.entries()) {
							activeWatches.delete(watchId);
							yield* Fiber.interrupt(entry.fiber);
							yield* Effect.ignore(entry.handle.close);
						}
						for (const [reqId, proc] of activeProcs.entries()) {
							activeProcs.delete(reqId);
							if (proc.close) {
								yield* Effect.ignore(proc.close);
							}
						}
						for (const [ptyId, pty] of activePtys.entries()) {
							activePtys.delete(ptyId);
							yield* Effect.ignore(pty.close(true));
						}
						for (const [streamId, out] of outboundStreams.entries()) {
							outboundStreams.delete(streamId);
							out.closed = true;
							yield* wakeOutboundWaiters(out, error);
						}
						inboundSinks.clear();

						yield* Effect.ignore(config.transport.close);
						yield* Deferred.succeed(closedDeferred, undefined);
					}),
				);

			const pumpOutboundStream = (
				requestId: string,
				streamId: string,
				windowBytes: number,
				windowChunks: number,
				source: Stream.Stream<Uint8Array, SandboxProxyError>,
			): Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope> => {
				outboundStreams.set(streamId, {
					requestId,
					streamId,
					window: createStreamWindow(streamId, windowBytes, windowChunks),
					waiters: [],
					closed: false,
				});
				return Effect.forkScoped(
					Effect.gen(function* () {
						const exit = yield* Effect.exit(
							Stream.runForEach(source, (chunk) =>
								sendStreamDataOverWire({
									outbound: outboundStreams,
									streamId,
									chunk,
									writeOptions: { eof: false, waitForCredit: true },
									sendFrame,
									getClosedError: () => closedError,
								}),
							),
						);
						if (Exit.isSuccess(exit) && !closedError) {
							yield* Effect.ignore(
								sendStreamDataOverWire({
									outbound: outboundStreams,
									streamId,
									chunk: new Uint8Array(0),
									writeOptions: { eof: true, waitForCredit: true },
									sendFrame,
									getClosedError: () => closedError,
								}),
							);
						}
					}),
				);
			};

			const dispatchRequest = (
				header: ToolsProxyRequestHeader,
				body: Uint8Array | undefined,
			): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (closedError !== undefined) {
						return;
					}
					if (activeRequests.has(header.requestId)) {
						yield* Effect.ignore(
							sendFrame({
								_tag: "Response",
								header: {
									requestId: header.requestId,
									ok: false,
									error: {
										code: "protocol_error",
										message: `Duplicate active requestId "${header.requestId}"`,
										retryable: false,
									},
								},
							}),
						);
						return;
					}
					const abort = new AbortController();
					const ctx: ServerRequestContext = {
						requestId: header.requestId,
						signal: abort.signal,
					};

					const execute = Effect.gen(function* () {
						if (closedError !== undefined) {
							return;
						}
						const respondError = (error: SandboxProxyError) =>
							Effect.ignore(
								sendFrame({
									_tag: "Response",
									header: {
										requestId: header.requestId,
										ok: false,
										error: sandboxErrorToWirePayload(error),
									},
								}),
							);

						const unsupported = (method: string) =>
							Effect.fail(
								new SandboxProxyError({
									code: "command_failed",
									message: `Tools proxy backend does not implement "${method}"`,
								}),
							);

						const run = Effect.gen(function* () {
							if (closedError !== undefined) {
								return yield* Effect.fail(closedError);
							}
							if (
								!config.permits(header.method) ||
								(config.authorize && !(yield* config.authorize(header.method)))
							)
								return yield* new SandboxProxyError({
									code: "auth_failed",
									message: "Method is outside this principal’s workspace grant.",
								});
							boundMethods.add(header.method);
							switch (header.method) {
								case "fs.read": {
									if (!config.backend.fsRead) return yield* unsupported(header.method);
									const res = yield* config.backend.fsRead(header.params, ctx);
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res.result },
										body: toOwnedBytes(res.body),
									});
									return;
								}
								case "fs.write": {
									if (!config.backend.fsWrite) return yield* unsupported(header.method);
									const res = yield* config.backend.fsWrite(
										header.params,
										body ?? new Uint8Array(0),
										ctx,
									);
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "fs.stat": {
									if (!config.backend.fsStat) return yield* unsupported(header.method);
									const res = yield* config.backend.fsStat(header.params, ctx);
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "fs.list": {
									if (!config.backend.fsList) return yield* unsupported(header.method);
									const res = yield* config.backend.fsList(header.params, ctx);
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "fs.watch": {
									if (!config.backend.fsWatch) return yield* unsupported(header.method);
									const watch = yield* config.backend.fsWatch(header.params, ctx);
									const watchFiber = yield* Effect.forkScoped(
										Effect.ignore(
											Stream.runForEach(watch.events, (ev) =>
												Effect.gen(function* () {
													const atMs = ev.atMs ?? (yield* Clock.currentTimeMillis);
													yield* sendFrame({
														_tag: "Event",
														header: {
															event: "fs.watch.event",
															watchId: watch.watchId,
															kind: ev.kind,
															path: ev.path,
															...(ev.previousPath !== undefined
																? { previousPath: ev.previousPath }
																: {}),
															atMs,
														},
													});
												}),
											),
										),
									).pipe(Effect.provideService(Scope.Scope, serverScope));
									activeWatches.set(watch.watchId, { handle: watch, fiber: watchFiber });
									yield* sendFrame({
										_tag: "Response",
										header: {
											requestId: header.requestId,
											ok: true,
											result: { watchId: watch.watchId },
										},
									});
									return;
								}
								case "fs.unwatch": {
									const existing = activeWatches.get(header.params.watchId);
									if (existing) {
										activeWatches.delete(header.params.watchId);
										yield* Fiber.interrupt(existing.fiber);
										yield* Effect.ignore(existing.handle.close);
									}
									const res: FsUnwatchResult = config.backend.fsUnwatch
										? yield* config.backend.fsUnwatch(header.params, ctx)
										: { removed: existing !== undefined };
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "proc.exec": {
									if (!config.backend.procExec) return yield* unsupported(header.method);
									const proc = yield* config.backend.procExec(header.params, ctx);
									activeProcs.set(header.requestId, proc);
									streamCounter += 1;
									const stdoutStreamId = proc.stdoutStreamId ?? `stdout_${streamCounter}`;
									const stderrStreamId =
										proc.stderr !== undefined
											? (proc.stderrStreamId ?? `stderr_${streamCounter}`)
											: undefined;
									const stdinStreamId =
										header.params.stdinMode === "stream"
											? (proc.stdinStreamId ?? `stdin_${streamCounter}`)
											: undefined;

									if (stdinStreamId !== undefined && proc.writeStdin) {
										inboundSinks.set(stdinStreamId, {
											requestId: header.requestId,
											window: createStreamWindow(
												stdinStreamId,
												negotiatedWindowBytes,
												negotiatedWindowChunks,
											),
											write: proc.writeStdin,
										});
									}

									yield* sendFrame({
										_tag: "Response",
										header: {
											requestId: header.requestId,
											ok: true,
											result: {
												pid: proc.pid,
												stdoutStreamId,
												...(stderrStreamId !== undefined ? { stderrStreamId } : {}),
												...(stdinStreamId !== undefined ? { stdinStreamId } : {}),
											},
										},
									});

									const stdoutFiber = yield* pumpOutboundStream(
										header.requestId,
										stdoutStreamId,
										header.params.stdoutWindowBytes ?? negotiatedWindowBytes,
										negotiatedWindowChunks,
										proc.stdout,
									).pipe(Effect.provideService(Scope.Scope, serverScope));

									const stderrFiber =
										stderrStreamId !== undefined && proc.stderr !== undefined
											? yield* pumpOutboundStream(
													header.requestId,
													stderrStreamId,
													header.params.stderrWindowBytes ?? negotiatedWindowBytes,
													negotiatedWindowChunks,
													proc.stderr,
												).pipe(Effect.provideService(Scope.Scope, serverScope))
											: undefined;

									yield* Effect.forkScoped(
										Effect.gen(function* () {
											const exitInfo = yield* Effect.exit(proc.waitExit);
											yield* Fiber.await(stdoutFiber);
											if (stderrFiber) {
												yield* Fiber.await(stderrFiber);
											}
											activeProcs.delete(header.requestId);
											if (stdinStreamId !== undefined) {
												markInboundStreamClosed(stdinStreamId);
											}
											if (Exit.isSuccess(exitInfo) && !closedError) {
												yield* Effect.ignore(
													sendFrame({
														_tag: "Event",
														header: {
															event: "proc.exit",
															requestId: header.requestId,
															exitCode: exitInfo.value.exitCode,
															signal: exitInfo.value.signal,
															timedOut: exitInfo.value.timedOut,
															durationMs: exitInfo.value.durationMs,
														},
													}),
												);
											}
										}),
									).pipe(Effect.provideService(Scope.Scope, serverScope));
									return;
								}
								case "proc.signal": {
									if (config.backend.procSignal) {
										const res = yield* config.backend.procSignal(header.params, ctx);
										yield* sendFrame({
											_tag: "Response",
											header: { requestId: header.requestId, ok: true, result: res },
										});
										return;
									}
									const proc = activeProcs.get(header.params.targetRequestId);
									const delivered = proc?.signal ? yield* proc.signal(header.params.signal) : false;
									yield* sendFrame({
										_tag: "Response",
										header: {
											requestId: header.requestId,
											ok: true,
											result: { delivered },
										},
									});
									return;
								}
								case "pty.open": {
									if (!config.backend.ptyOpen) return yield* unsupported(header.method);
									const pty = yield* config.backend.ptyOpen(header.params, ctx);
									activePtys.set(pty.ptyId, pty);
									streamCounter += 1;
									const outputStreamId = pty.outputStreamId ?? `pty_out_${streamCounter}`;
									const inputStreamId = pty.inputStreamId ?? `pty_in_${streamCounter}`;

									inboundSinks.set(inputStreamId, {
										requestId: header.requestId,
										window: createStreamWindow(
											inputStreamId,
											negotiatedWindowBytes,
											negotiatedWindowChunks,
										),
										write: pty.writeInput,
									});

									yield* sendFrame({
										_tag: "Response",
										header: {
											requestId: header.requestId,
											ok: true,
											result: {
												ptyId: pty.ptyId,
												pid: pty.pid,
												outputStreamId,
												inputStreamId,
											},
										},
									});

									const outFiber = yield* pumpOutboundStream(
										header.requestId,
										outputStreamId,
										header.params.windowBytes ?? negotiatedWindowBytes,
										negotiatedWindowChunks,
										pty.output,
									).pipe(Effect.provideService(Scope.Scope, serverScope));

									yield* Effect.forkScoped(
										Effect.gen(function* () {
											const exitInfo = yield* Effect.exit(pty.waitExit);
											yield* Fiber.await(outFiber);
											activePtys.delete(pty.ptyId);
											markInboundStreamClosed(inputStreamId);
											if (Exit.isSuccess(exitInfo) && !closedError) {
												yield* Effect.ignore(
													sendFrame({
														_tag: "Event",
														header: {
															event: "pty.exit",
															ptyId: pty.ptyId,
															requestId: header.requestId,
															exitCode: exitInfo.value.exitCode,
															signal: exitInfo.value.signal,
															durationMs: exitInfo.value.durationMs,
														},
													}),
												);
											}
										}),
									).pipe(Effect.provideService(Scope.Scope, serverScope));
									return;
								}
								case "pty.resize": {
									const res = config.backend.ptyResize
										? yield* config.backend.ptyResize(header.params, ctx)
										: yield* Effect.gen(function* () {
												const pty = activePtys.get(header.params.ptyId);
												if (!pty) {
													return yield* Effect.fail(
														new SandboxProxyError({
															code: "command_failed",
															message: `Unknown PTY "${header.params.ptyId}"`,
														}),
													);
												}
												return yield* pty.resize(header.params.cols, header.params.rows);
											});
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "pty.signal": {
									const res = config.backend.ptySignal
										? yield* config.backend.ptySignal(header.params, ctx)
										: yield* Effect.gen(function* () {
												const pty = activePtys.get(header.params.ptyId);
												if (!pty) return { delivered: false };
												const delivered = yield* pty.signal(header.params.signal);
												return { delivered };
											});
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
								case "pty.close": {
									const res = config.backend.ptyClose
										? yield* config.backend.ptyClose(header.params, ctx)
										: yield* Effect.gen(function* () {
												const pty = activePtys.get(header.params.ptyId);
												if (!pty) return { closed: false };
												activePtys.delete(header.params.ptyId);
												const closed = yield* pty.close(header.params.force);
												return { closed };
											});
									yield* sendFrame({
										_tag: "Response",
										header: { requestId: header.requestId, ok: true, result: res },
									});
									return;
								}
							}
						});

						const exit = yield* Effect.exit(run).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									activeRequests.delete(header.requestId);
								}),
							),
						);
						if (Exit.isFailure(exit) && !closedError) {
							const err = mapProtocolError(Cause.squash(exit.cause));
							yield* respondError(err);
						}
					});

					const fiber = yield* Effect.forkScoped(execute).pipe(
						Effect.provideService(Scope.Scope, serverScope),
					);
					activeRequests.set(header.requestId, { abort, fiber });
				});

			let handshakeDone = false;

			const handleFrame = (frame: ToolsProxyFrame): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (closedError !== undefined) {
						return;
					}
					if (!handshakeDone) {
						if (frame._tag !== "Hello") {
							const err = new SandboxProxyError({
								code: "frame_error",
								message: `Expected Hello as first client frame, received ${frame._tag}`,
							});
							yield* teardownAll(err, {
								code: "protocol_error",
								reason: err.message,
								clean: false,
							});
							return;
						}
						const check = validateToolsProxyHello(frame.header, config.authToken, {
							...(config.minVersion !== undefined ? { minVersion: config.minVersion } : {}),
							...(config.maxVersion !== undefined ? { maxVersion: config.maxVersion } : {}),
							...(config.maxFrameBytes !== undefined
								? { maxFrameBytes: config.maxFrameBytes }
								: {}),
							...(config.defaultStreamWindowBytes !== undefined
								? { defaultStreamWindowBytes: config.defaultStreamWindowBytes }
								: {}),
							...(config.defaultStreamWindowChunks !== undefined
								? { defaultStreamWindowChunks: config.defaultStreamWindowChunks }
								: {}),
						});
						if (!check.ok) {
							const err = new SandboxProxyError({
								code: mapToolsProxyCode(check.code),
								message: check.message,
							});
							yield* teardownAll(err, {
								code: check.code,
								reason: check.message,
								clean: false,
							});
							return;
						}

						handshakeDone = true;
						negotiatedMaxFrameBytes = check.maxFrameBytes;
						negotiatedWindowBytes = check.defaultStreamWindowBytes;
						negotiatedWindowChunks = check.defaultStreamWindowChunks;

						const ack: ToolsProxyHelloAck = {
							protocolVersion: check.negotiatedVersion,
							serverName: config.serverName ?? "hudson-tools-proxy",
							serverVersion: config.serverVersion ?? "1.0.0",
							workspaceRoot: config.workspaceRoot,
							maxFrameBytes: check.maxFrameBytes,
							defaultStreamWindowBytes: check.defaultStreamWindowBytes,
							defaultStreamWindowChunks: check.defaultStreamWindowChunks,
							capabilities: {
								pty:
									config.permits("pty.open") &&
									(config.capabilities?.pty ?? !!config.backend.ptyOpen),
								watch:
									config.permits("fs.watch") &&
									(config.capabilities?.watch ?? !!config.backend.fsWatch),
							},
						};

						const ackExit = yield* Effect.exit(sendFrame({ _tag: "HelloAck", header: ack }));
						if (Exit.isFailure(ackExit)) {
							const err = mapProtocolError(Cause.squash(ackExit.cause));
							yield* teardownAll(err);
							return;
						}

						yield* Deferred.succeed(handshakeDeferred, {
							protocolVersion: check.negotiatedVersion,
							maxFrameBytes: check.maxFrameBytes,
							defaultStreamWindowBytes: check.defaultStreamWindowBytes,
							defaultStreamWindowChunks: check.defaultStreamWindowChunks,
							clientName: frame.header.clientName,
							clientVersion: frame.header.clientVersion,
						});
						return;
					}

					switch (frame._tag) {
						case "Request": {
							yield* dispatchRequest(frame.header, frame.body);
							return;
						}

						case "Cancel": {
							const req = activeRequests.get(frame.header.requestId);
							if (req) {
								activeRequests.delete(frame.header.requestId);
								req.abort.abort();
								yield* Fiber.interrupt(req.fiber);
							}
							const proc = activeProcs.get(frame.header.requestId);
							if (proc?.close) {
								yield* Effect.ignore(proc.close);
							}
							return;
						}

						case "StreamData": {
							if (revoked()) {
								yield* teardownAll(revokedError());
								return;
							}
							const sink = inboundSinks.get(frame.header.streamId);
							if (!sink) {
								if (closedInboundStreamIds.has(frame.header.streamId)) {
									return;
								}
								const err = new SandboxProxyError({
									code: "frame_error",
									message: `Unknown inbound stream "${frame.header.streamId}"`,
								});
								yield* teardownAll(err, {
									code: "protocol_error",
									reason: err.message,
									clean: false,
								});
								return;
							}
							const step = consumeStreamWindowSend(
								sink.window,
								frame.header.seq,
								frame.body.byteLength,
								frame.header.eof,
							);
							if (!step.ok) {
								const err = new SandboxProxyError({
									code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
									message: step.message,
								});
								yield* teardownAll(err, {
									code: step.code,
									reason: step.message,
									clean: false,
								});
								return;
							}
							sink.window = step.state;
							yield* Effect.ignore(sink.write(frame.body, frame.header.eof));
							if (frame.header.eof) {
								inboundSinks.delete(frame.header.streamId);
							} else {
								const credited = applyStreamWindowCredit(sink.window, frame.body.byteLength, 1);
								if (credited.ok) {
									sink.window = credited.state;
									yield* Effect.ignore(
										sendFrame({
											_tag: "StreamCredit",
											header: {
												requestId: sink.requestId,
												streamId: frame.header.streamId,
												grantBytes: frame.body.byteLength,
												grantChunks: 1,
											},
										}),
									);
								}
							}
							return;
						}

						case "StreamCredit": {
							const out = outboundStreams.get(frame.header.streamId);
							if (!out) return;
							const step = applyStreamWindowCredit(
								out.window,
								frame.header.grantBytes,
								frame.header.grantChunks,
							);
							if (!step.ok) {
								const err = new SandboxProxyError({
									code: step.code === "window_exceeded" ? "window_exceeded" : "frame_error",
									message: step.message,
								});
								yield* teardownAll(err, {
									code: step.code,
									reason: step.message,
									clean: false,
								});
								return;
							}
							out.window = step.state;
							yield* wakeOutboundWaiters(out);
							return;
						}

						case "Close": {
							yield* teardownAll(
								new SandboxProxyError({
									code: "disconnected",
									message: frame.header.reason || "Client closed proxy connection",
								}),
							);
							return;
						}

						case "Hello":
						case "HelloAck":
						case "Response":
						case "Event": {
							const err = new SandboxProxyError({
								code: "frame_error",
								message: `Unexpected ${frame._tag} frame from tools proxy client`,
							});
							yield* teardownAll(err, {
								code: "protocol_error",
								reason: err.message,
								clean: false,
							});
							return;
						}
					}
				});

			const { frames } = decodeTransportFrames(config.transport, localMaxFrameBytes);
			yield* Effect.forkScoped(
				Effect.gen(function* () {
					while (!closedError) {
						yield* Effect.sleep("100 millis");
						if (revoked()) {
							yield* teardownAll(revokedError());
							return;
						}
					}
				}),
			);
			const readerFiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					const exit = yield* Effect.exit(Stream.runForEach(frames, handleFrame));
					if (Exit.isFailure(exit)) {
						yield* teardownAll(mapProtocolError(Cause.squash(exit.cause)));
						return;
					}
					yield* teardownAll(
						new SandboxProxyError({
							code: "disconnected",
							message: "Client disconnected",
						}),
					);
				}),
			);

			const negotiated = yield* Effect.gen(function* () {
				const awaitHello = Deferred.await(handshakeDeferred);
				if (config.handshakeTimeout !== undefined) {
					const timed = yield* Effect.timeoutOption(
						awaitHello,
						Duration.fromInputUnsafe(config.handshakeTimeout),
					);
					if (Option.isNone(timed)) {
						const err = new SandboxProxyError({
							code: "timeout",
							message: "Timed out waiting for client Hello frame",
						});
						yield* teardownAll(err, {
							code: "timeout",
							reason: err.message,
							clean: false,
						});
						yield* Fiber.interrupt(readerFiber);
						return yield* Effect.fail(err);
					}
					return timed.value;
				}
				return yield* awaitHello;
			}).pipe(
				Effect.onError((cause) =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							yield* teardownAll(mapProtocolError(Cause.squash(cause)));
							yield* Fiber.interrupt(readerFiber);
						}),
					),
				),
			);

			const handle: SandboxProxyServerHandle = {
				negotiated,
				waitClosed: Deferred.await(closedDeferred),
				close: (reason = "server_close", code: ToolsProxyErrorCode = "cancelled") =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							yield* teardownAll(
								new SandboxProxyError({
									code: "disconnected",
									message: reason,
								}),
								{ code, reason, clean: true },
							);
							yield* Fiber.interrupt(readerFiber);
						}),
					),
			};

			return { handle, teardownAll, readerFiber };
		}),
		({ teardownAll, readerFiber }) =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					yield* teardownAll(
						new SandboxProxyError({
							code: "disconnected",
							message: "Sandbox proxy server scope released",
						}),
						{ code: "cancelled", reason: "scope_closed", clean: true },
					);
					yield* Fiber.interrupt(readerFiber);
				}),
			),
	).pipe(Effect.map(({ handle }) => handle));
}
