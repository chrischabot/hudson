import { compressBytes } from "@hudson/protocol/compress";
import { awaitAbortSignal } from "@hudson/shared/timing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import {
	EVENT_IDLE_TIMEOUT_MS,
	HEADER_TIMEOUT_MS,
	type ModelCapabilities,
	OPENAI_API_RESOURCE,
	TransportError,
	UNCOMPRESSED_REFUSAL_BYTES,
	ZSTD_THRESHOLD_BYTES,
} from "./types.ts";

const ALLOWED_TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"content-type",
	"accept",
	"content-encoding",
	"user-agent",
	"openai-beta",
	"x-client-request-id",
	"session_id",
	"session-id",
	"thread-id",
	"x-api-key",
	"anthropic-version",
	"anthropic-beta",
	"x-goog-api-key",
	"api-revision",
	"http-referer",
	"x-title",
]);

const UPLOAD_CHUNK_BYTES = 65_536;

interface MeteredUpload {
	readonly totalBytes: () => number;
	readonly handedOverBytes: () => number;
	readonly unfinished: () => boolean;
	readonly createStream: () => ReadableStream<Uint8Array>;
}

function createMeteredUpload(
	bytes: Uint8Array<ArrayBuffer>,
	chunkBytes = UPLOAD_CHUNK_BYTES,
): MeteredUpload {
	const total = bytes.byteLength;
	const pieceSize = Math.max(1, Math.min(chunkBytes, total || 1));
	let handedOver = 0;
	return {
		totalBytes: () => total,
		handedOverBytes: () => handedOver,
		unfinished: () => handedOver < total,
		createStream: () => {
			let offset = 0;
			return new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset >= total) {
						controller.close();
						return;
					}
					const end = Math.min(total, offset + pieceSize);
					const slice = bytes.subarray(offset, end);
					offset = end;
					handedOver = end;
					controller.enqueue(slice);
					if (offset >= total) controller.close();
				},
			});
		},
	};
}

function buildUploadAwareTransportError(
	base: {
		readonly code: "header_timeout" | "network_error" | "websocket_closed";
		readonly status?: number;
		readonly message: string;
	},
	upload?: MeteredUpload,
): TransportError {
	const unfinished = upload ? upload.unfinished() : false;
	return new TransportError({
		code: base.code,
		...(base.status !== undefined ? { status: base.status } : {}),
		message: base.message,
		...(unfinished && upload
			? { uploadUnfinished: true, uploadHandedOverBytes: upload.handedOverBytes() }
			: {}),
	});
}

export type UnderlyingFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface GuardedPayloadEncoding {
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly compressed: boolean;
	readonly plainBytes: number;
	readonly wireBytes: number;
}

export interface HudsonGuardedFetchConfig {
	readonly baseFetch?: UnderlyingFetch;
	readonly allowedOrigins?: readonly string[];
	readonly capabilities?: Partial<ModelCapabilities> | (() => Partial<ModelCapabilities>);
	readonly defaultHeaders?: Record<string, string>;
	readonly headerTimeoutMs?: number;
	readonly firstEventTimeoutMs?: number;
	readonly thinkingTimeoutMs?: number;
	readonly eventIdleTimeoutMs?: number;
	readonly meteredUpload?: boolean;
	readonly clock?: Clock.Clock;
	readonly onDispatch?: (info: {
		readonly url: string;
		readonly plainBytes: number;
		readonly wireBytes: number;
		readonly compressed: boolean;
	}) => void;
}

type HudsonGuardedFetch = ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) & {
	readonly send: (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => Effect.Effect<Response, TransportError>;
	readonly preconnect: (url: string | URL) => void;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [new URL(OPENAI_API_RESOURCE).origin];
const HTTP_DATE_RE = /^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/u;
const PROXY_HTML_RE = /(?:<!doctype\s+html|<html\b|<head\b|<body\b|upstream connect error)/iu;
const MAX_ZSTD_ENCODED_LIMIT = 64 * 1024 * 1024;

function normalizeAllowedOrigins(origins: readonly string[] | undefined): ReadonlySet<string> {
	const source = origins && origins.length > 0 ? origins : DEFAULT_ALLOWED_ORIGINS;
	const out = new Set<string>();
	for (const raw of source) {
		try {
			const parsed = new URL(raw);
			out.add(parsed.origin);
		} catch {}
	}
	return out;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
	if (!headerValue) return undefined;
	const trimmed = headerValue.trim();
	if (/^\d+$/u.test(trimmed)) {
		const seconds = Number(trimmed);
		if (Number.isSafeInteger(seconds) && seconds >= 0) {
			return seconds * 1000;
		}
	}
	if (HTTP_DATE_RE.test(trimmed)) {
		const targetMs = Date.parse(trimmed);
		if (Number.isFinite(targetMs)) {
			return Math.max(0, targetMs - nowMs);
		}
	}
	return undefined;
}

function rebuildAllowlistedHeaders(
	sourceHeaders: Headers | undefined,
	defaultHeaders: Record<string, string> | undefined,
	compressed: boolean,
): Headers {
	const out = new Headers();
	if (defaultHeaders) {
		for (const [key, value] of Object.entries(defaultHeaders)) {
			const lower = key.toLowerCase();
			if (ALLOWED_TRANSPORT_HEADERS.has(lower)) {
				out.set(lower, value);
			}
		}
	}
	if (sourceHeaders) {
		sourceHeaders.forEach((value, key) => {
			const lower = key.toLowerCase();
			if (ALLOWED_TRANSPORT_HEADERS.has(lower)) {
				out.set(lower, value);
			}
		});
	}
	if (compressed) {
		out.set("content-encoding", "zstd");
	} else {
		const existingEncoding = out.get("content-encoding");
		if (existingEncoding && existingEncoding.toLowerCase() === "zstd") {
			out.delete("content-encoding");
		}
	}
	return out;
}

export function isLargeProxy503(
	status: number,
	plainBytes: number,
	contentType?: string | null,
	bodySnippet?: string,
): boolean {
	if (status !== 503) return false;
	if (plainBytes > ZSTD_THRESHOLD_BYTES) return true;
	if (contentType?.toLowerCase().includes("text/html")) return true;
	if (bodySnippet && PROXY_HTML_RE.test(bodySnippet)) return true;
	return false;
}

function toOwnedUint8(view: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(view.byteLength);
	out.set(view);
	return out;
}

function extractBodyBytes(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): Effect.Effect<Uint8Array<ArrayBuffer>, TransportError> {
	return Effect.tryPromise({
		try: async () => {
			const rawBody = init?.body;
			if (rawBody !== undefined && rawBody !== null) {
				if (typeof rawBody === "string") {
					return toOwnedUint8(textEncoder.encode(rawBody));
				}
				if (rawBody instanceof Uint8Array) {
					return toOwnedUint8(rawBody);
				}
				if (rawBody instanceof ArrayBuffer) {
					return toOwnedUint8(new Uint8Array(rawBody));
				}
				if (ArrayBuffer.isView(rawBody)) {
					return toOwnedUint8(
						new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength),
					);
				}
				if (rawBody instanceof Blob) {
					return toOwnedUint8(new Uint8Array(await rawBody.arrayBuffer()));
				}
				if (rawBody instanceof URLSearchParams) {
					return toOwnedUint8(textEncoder.encode(rawBody.toString()));
				}
				const buf = await new Response(rawBody).arrayBuffer();
				return toOwnedUint8(new Uint8Array(buf));
			}
			if (input instanceof Request && input.body !== null) {
				const buf = await input.clone().arrayBuffer();
				return toOwnedUint8(new Uint8Array(buf));
			}
			return new Uint8Array(0);
		},
		catch: (error) =>
			new TransportError({
				code: "network_error",
				message: error instanceof Error ? error.message : "Failed to read request body bytes",
			}),
	});
}

function encodeGuardedPayload(
	plainBytes: Uint8Array<ArrayBuffer>,
	capabilities: Partial<ModelCapabilities>,
	signal?: AbortSignal,
): Effect.Effect<GuardedPayloadEncoding, TransportError> {
	return Effect.gen(function* () {
		const size = plainBytes.byteLength;
		const zstdEnabled = capabilities.zstd === "yes";
		if (!zstdEnabled && size > UNCOMPRESSED_REFUSAL_BYTES) {
			return yield* Effect.fail(
				new TransportError({
					code: "payload_too_large",
					message: `Uncompressed request payload (${String(size)} bytes) exceeds refusal limit (${String(UNCOMPRESSED_REFUSAL_BYTES)} bytes)`,
				}),
			);
		}
		if (zstdEnabled && size > ZSTD_THRESHOLD_BYTES) {
			const compressed = yield* Effect.mapError(
				compressBytes(plainBytes, "zstd", {
					maxEncodedBytes: MAX_ZSTD_ENCODED_LIMIT,
					...(signal ? { signal } : {}),
				}),
				(err) =>
					new TransportError({
						code: err._tag === "CompressionAbortedError" ? "aborted" : "payload_too_large",
						message: `Failed to zstd-compress request payload: ${err.message}`,
					}),
			);
			if (compressed.byteLength > UNCOMPRESSED_REFUSAL_BYTES) {
				return yield* Effect.fail(
					new TransportError({
						code: "payload_too_large",
						message: `Compressed request payload (${String(compressed.byteLength)} bytes) exceeds transport limit (${String(UNCOMPRESSED_REFUSAL_BYTES)} bytes)`,
					}),
				);
			}
			return {
				bytes: compressed,
				compressed: true,
				plainBytes: size,
				wireBytes: compressed.byteLength,
			};
		}
		return {
			bytes: plainBytes,
			compressed: false,
			plainBytes: size,
			wireBytes: size,
		};
	});
}

const THINKING_FRAME_RE =
	/"(?:thinking_delta|thinking|reasoning)"|"thought"\s*:\s*true|event:\s*ping/iu;
const CONTENT_FRAME_RE = /"(?:text_delta|input_json_delta|functionCall)"/iu;

function wrapBodyWithIdleTimeout(
	body: ReadableStream<Uint8Array>,
	clock: Clock.Clock,
	firstEventTimeoutMs: number,
	thinkingTimeoutMs: number,
	idleTimeoutMs: number,
	callerSignal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let finished = false;
	let watchdogArmed = false;
	let lastBreak = false;
	let lastCr = false;
	let frameTail = "";
	let watchdogFiber: Fiber.Fiber<void, never> | undefined;
	let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;

	const stopWatchdog = () => {
		if (watchdogFiber) {
			const current = watchdogFiber;
			watchdogFiber = undefined;
			Effect.runFork(Fiber.interrupt(current));
		}
	};

	const onAbort = () => {
		if (finished) return;
		finished = true;
		stopWatchdog();
		const err = new TransportError({
			code: "aborted",
			message: "Response stream aborted by caller",
		});
		controllerRef?.error(err);
		void reader.cancel(err).catch(() => {});
	};

	const finish = () => {
		if (finished) return;
		finished = true;
		stopWatchdog();
		callerSignal?.removeEventListener("abort", onAbort);
	};

	const armWatchdog = (phase: "first_event" | "thinking" | "idle") => {
		stopWatchdog();
		const timeoutMs =
			phase === "first_event"
				? firstEventTimeoutMs
				: phase === "thinking"
					? thinkingTimeoutMs
					: idleTimeoutMs;
		if (finished || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
		const timerEffect = Effect.flatMap(clock.sleep(Duration.millis(timeoutMs)), () =>
			Effect.sync(() => {
				if (finished) return;
				finished = true;
				watchdogFiber = undefined;
				callerSignal?.removeEventListener("abort", onAbort);
				const err = new TransportError({
					code: "idle_timeout",
					message: `Response stream exceeded ${phase} timeout of ${String(timeoutMs)} ms`,
				});
				controllerRef?.error(err);
				void reader.cancel(err).catch(() => {});
			}),
		);
		watchdogFiber = Effect.runFork(Effect.provideService(timerEffect, Clock.Clock, clock));
	};

	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				controllerRef = controller;
				if (callerSignal) {
					if (callerSignal.aborted) {
						onAbort();
						return;
					}
					callerSignal.addEventListener("abort", onAbort, { once: true });
				}
			},
			async pull(controller) {
				if (!watchdogArmed) {
					watchdogArmed = true;
					armWatchdog("first_event");
				}
				try {
					const result = await reader.read();
					if (finished) return;
					if (result.done) {
						finish();
						controller.close();
						return;
					}
					const chunk = result.value;
					if (chunk.byteLength > 0) {
						const decoded = textDecoder.decode(chunk, { stream: true });
						frameTail = (frameTail + decoded).slice(-2048);
					}
					let sawEventBoundary = false;
					for (let i = 0; i < chunk.byteLength; i++) {
						const byte = chunk[i] ?? 0;
						if (byte === 0x0a && lastCr) {
							lastCr = false;
							continue;
						}
						lastCr = byte === 0x0d;
						const isLineBreak = lastCr || byte === 0x0a;
						if (isLineBreak && lastBreak) {
							sawEventBoundary = true;
						}
						lastBreak = isLineBreak;
					}
					if (sawEventBoundary) {
						const inThinking =
							THINKING_FRAME_RE.test(frameTail) && !CONTENT_FRAME_RE.test(frameTail);
						frameTail = "";
						armWatchdog(inThinking ? "thinking" : "idle");
					}
					controller.enqueue(chunk);
				} catch (error) {
					if (!finished) {
						finish();
						const mapped =
							error instanceof TransportError
								? error
								: callerSignal?.aborted
									? new TransportError({
											code: "aborted",
											message: "Response stream aborted",
										})
									: new TransportError({
											code: "network_error",
											message:
												error instanceof Error ? error.message : "Response stream read failed",
										});
						controller.error(mapped);
						await reader.cancel().catch(() => {});
					}
				}
			},
			async cancel(reason) {
				finish();
				await reader.cancel(reason).catch(() => {});
			},
		},
		{ highWaterMark: 0 },
	);
}

function resolveRequestDetails(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): {
	readonly urlString: string;
	readonly method: string;
	readonly headers: Headers;
	readonly signal: AbortSignal | undefined;
} {
	const urlString =
		input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	if (init?.headers) {
		const extra = new Headers(init.headers);
		extra.forEach((value, key) => {
			headers.set(key, value);
		});
	}
	const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
	return { urlString, method, headers, signal };
}

export function sendGuardedRequest(
	config: HudsonGuardedFetchConfig,
	input: RequestInfo | URL,
	init?: RequestInit,
): Effect.Effect<Response, TransportError> {
	return Effect.gen(function* () {
		const clock = config.clock ?? (yield* Clock.Clock);
		const allowedOrigins = normalizeAllowedOrigins(config.allowedOrigins);
		const headerTimeoutMs = config.headerTimeoutMs ?? HEADER_TIMEOUT_MS;
		const eventIdleTimeoutMs = config.eventIdleTimeoutMs ?? EVENT_IDLE_TIMEOUT_MS;
		const firstEventTimeoutMs = config.firstEventTimeoutMs ?? eventIdleTimeoutMs;
		const thinkingTimeoutMs = config.thinkingTimeoutMs ?? eventIdleTimeoutMs;
		const baseFetch = config.baseFetch ?? globalThis.fetch;

		const { urlString, method, headers: rawHeaders, signal } = resolveRequestDetails(input, init);

		if (signal?.aborted) {
			return yield* Effect.fail(
				new TransportError({
					code: "aborted",
					message: "Request aborted before dispatch",
				}),
			);
		}

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(urlString);
		} catch {
			return yield* Effect.fail(
				new TransportError({
					code: "origin_forbidden",
					message: `Malformed request URL: ${urlString}`,
				}),
			);
		}

		if (method !== "POST") {
			return yield* Effect.fail(
				new TransportError({
					code: "origin_forbidden",
					message: `Guarded inference transport permits POST only (received ${method})`,
				}),
			);
		}

		if (!allowedOrigins.has(parsedUrl.origin)) {
			return yield* Effect.fail(
				new TransportError({
					code: "origin_forbidden",
					message: `Origin ${parsedUrl.origin} is not in the allowed inference origin set`,
				}),
			);
		}

		const caps =
			typeof config.capabilities === "function"
				? config.capabilities()
				: (config.capabilities ?? {});

		const rawBytes = yield* extractBodyBytes(input, init);
		const encoded = yield* encodeGuardedPayload(rawBytes, caps, signal);
		const headers = rebuildAllowlistedHeaders(
			rawHeaders,
			config.defaultHeaders,
			encoded.compressed,
		);

		config.onDispatch?.({
			url: parsedUrl.toString(),
			plainBytes: encoded.plainBytes,
			wireBytes: encoded.wireBytes,
			compressed: encoded.compressed,
		});

		const upload = config.meteredUpload ? createMeteredUpload(encoded.bytes) : undefined;
		const innerController = new AbortController();

		const doFetch: Effect.Effect<Response, TransportError> = Effect.tryPromise({
			try: (effectSignal) => {
				const fetchSignal = signal
					? AbortSignal.any([signal, innerController.signal, effectSignal])
					: AbortSignal.any([innerController.signal, effectSignal]);
				const body = upload ? upload.createStream() : encoded.bytes;
				const reqInit: RequestInit & { duplex?: "half" } = {
					method: "POST",
					headers,
					body,
					redirect: "manual",
					signal: fetchSignal,
					...(upload ? { duplex: "half" as const } : {}),
				};
				return baseFetch(parsedUrl.toString(), reqInit);
			},
			catch: (error) => {
				if (error instanceof TransportError) return error;
				if (signal?.aborted) {
					return new TransportError({
						code: "aborted",
						message: "Request aborted while awaiting response headers",
					});
				}
				if (innerController.signal.aborted) {
					return buildUploadAwareTransportError(
						{
							code: "header_timeout",
							message: `Request exceeded header timeout of ${String(headerTimeoutMs)} ms`,
						},
						upload,
					);
				}
				return buildUploadAwareTransportError(
					{
						code: "network_error",
						message: error instanceof Error ? error.message : "Network request failed",
					},
					upload,
				);
			},
		});

		const headerTimer: Effect.Effect<never, TransportError> = Effect.flatMap(
			clock.sleep(Duration.millis(headerTimeoutMs)),
			() =>
				Effect.suspend(() => {
					const timeoutError = buildUploadAwareTransportError(
						{
							code: "header_timeout",
							message: `Request exceeded header timeout of ${String(headerTimeoutMs)} ms`,
						},
						upload,
					);
					innerController.abort(timeoutError);
					return Effect.fail(timeoutError);
				}),
		);

		const racedFetch: Effect.Effect<Response, TransportError> =
			Number.isFinite(headerTimeoutMs) && headerTimeoutMs > 0
				? Effect.raceFirst(doFetch, headerTimer)
				: doFetch;

		const response = yield* signal
			? Effect.raceFirst(
					racedFetch,
					Effect.flatMap(awaitAbortSignal(signal), () => Effect.never).pipe(
						Effect.catch(() => {
							innerController.abort();
							return Effect.fail(
								new TransportError({
									code: "aborted",
									message: "Request aborted while awaiting response headers",
								}),
							);
						}),
					),
				)
			: racedFetch;

		if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
			if (response.body) {
				yield* Effect.promise(() => response.body?.cancel().catch(() => {}) ?? Promise.resolve());
			}
			return yield* Effect.fail(
				new TransportError({
					code: "redirect_forbidden",
					status: response.status,
					message: `Redirect response (${String(response.status)}) forbidden on guarded inference transport`,
				}),
			);
		}

		if (response.status === 408 && upload?.unfinished()) {
			if (response.body) {
				yield* Effect.promise(() => response.body?.cancel().catch(() => {}) ?? Promise.resolve());
			}
			return yield* Effect.fail(
				buildUploadAwareTransportError(
					{
						code: "header_timeout",
						status: 408,
						message: "HTTP 408 returned while request upload was incomplete",
					},
					upload,
				),
			);
		}

		if (response.status === 503) {
			const nowMs = yield* clock.currentTimeMillis;
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
			const contentType = response.headers.get("content-type");
			if (isLargeProxy503(response.status, encoded.plainBytes, contentType)) {
				if (response.body) {
					yield* Effect.promise(() => response.body?.cancel().catch(() => {}) ?? Promise.resolve());
				}
				return yield* Effect.fail(
					new TransportError({
						code: "proxy_large_503",
						status: 503,
						message: `Proxy returned 503 for large payload (${String(encoded.plainBytes)} bytes)`,
						...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					}),
				);
			}
			if (response.body) {
				const rawErrBytes = yield* Effect.tryPromise({
					try: async () => toOwnedUint8(new Uint8Array(await response.arrayBuffer())),
					catch: (error) =>
						new TransportError({
							code: "network_error",
							status: 503,
							message: error instanceof Error ? error.message : "Failed reading 503 response body",
						}),
				});
				const snippet = textDecoder.decode(
					rawErrBytes.subarray(0, Math.min(rawErrBytes.byteLength, 4096)),
				);
				if (isLargeProxy503(503, encoded.plainBytes, contentType, snippet)) {
					return yield* Effect.fail(
						new TransportError({
							code: "proxy_large_503",
							status: 503,
							message: "Proxy returned 503 HTML/gateway error response",
							...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
						}),
					);
				}
				return new Response(rawErrBytes, {
					status: response.status,
					statusText: response.statusText,
					headers: response.headers,
				});
			}
		}

		if (!response.body) {
			return response;
		}

		const guardedStream = wrapBodyWithIdleTimeout(
			response.body,
			clock,
			firstEventTimeoutMs,
			thinkingTimeoutMs,
			eventIdleTimeoutMs,
			signal,
		);
		return new Response(guardedStream, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	});
}

export function createWebSocketUploadError(message: string, byteLength: number): TransportError {
	return new TransportError({
		code: "websocket_closed",
		message,
		...(byteLength > UPLOAD_CHUNK_BYTES
			? { uploadUnfinished: true, uploadHandedOverBytes: 0 }
			: {}),
	});
}

export function createHudsonGuardedFetch(
	config: HudsonGuardedFetchConfig = {},
): HudsonGuardedFetch {
	const send = (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Effect.Effect<Response, TransportError> => sendGuardedRequest(config, input, init);

	const callable = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const effect = config.clock
			? Effect.provideService(send(input, init), Clock.Clock, config.clock)
			: send(input, init);
		const exit = await Effect.runPromiseExit(effect);
		if (Exit.isSuccess(exit)) {
			return exit.value;
		}
		throw Cause.squash(exit.cause);
	};

	return Object.assign(callable, {
		send,
		preconnect: (_url: string | URL) => {},
	});
}
