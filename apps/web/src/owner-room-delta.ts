import type { SspSession } from "@hudson/client/ssp-session";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

interface DeltaFrame {
	readonly seq: number;
	readonly delta: string;
	readonly partialText: string;
	readonly streaming: boolean;
	readonly head: number;
	readonly epoch: number;
	readonly conversationId: string;
	readonly reset: boolean;
}

interface LiveBody {
	readonly kind?: unknown;
	readonly conversationId?: unknown;
	readonly streaming?: unknown;
	readonly partialText?: unknown;
	readonly cursor?: {
		readonly epoch?: unknown;
		readonly live?: unknown;
		readonly head?: unknown;
	};
}

function parseLiveBody(raw: unknown): LiveBody | null {
	let parsed = raw;
	if (raw instanceof Uint8Array) {
		try {
			parsed = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(raw));
		} catch {
			return null;
		}
	} else if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (parsed === null || typeof parsed !== "object") return null;
	return parsed as LiveBody;
}

export function createOwnerRoomDeltaHandler(options: {
	readonly session: SspSession;
	readonly threadId: string;
	readonly sessionScope: Scope.Scope;
	readonly headers: Readonly<Record<string, string>>;
	readonly json: (value: unknown, status?: number) => Response;
}) {
	const { session, threadId, sessionScope, headers, json } = options;
	const textEncoder = new TextEncoder();
	let closed = false;
	let seq = 0;
	let activeConversationId = "1";
	let lastPartialText = "";
	let lastStreaming = false;
	let lastHead = 0;
	let lastEpoch = 0;
	let liveFiber: Fiber.Fiber<unknown, unknown> | undefined;
	const listeners = new Set<(frame: DeltaFrame) => void>();
	const activeClosers = new Set<() => void>();

	const notifyListeners = (frame: DeltaFrame) => {
		for (const listener of Array.from(listeners)) {
			listener(frame);
		}
	};

	const startLiveSubscription = (convId: string) => {
		if (closed) return;
		if (liveFiber !== undefined) {
			const prev = liveFiber;
			liveFiber = undefined;
			Effect.runFork(Fiber.interrupt(prev));
		}
		activeConversationId = convId;
		liveFiber = Effect.runSync(
			session.subscribe(`conversation:${threadId}:${convId}`).pipe(
				Stream.runForEach((frame) =>
					Effect.sync(() => {
						if (closed) return;
						const body = parseLiveBody(frame.body);
						if (body?.kind !== "live") return;
						const partialText = typeof body.partialText === "string" ? body.partialText : "";
						const streaming = body.streaming === true;
						const head =
							typeof body.cursor?.head === "number" && Number.isSafeInteger(body.cursor.head)
								? body.cursor.head
								: lastHead;
						const epoch =
							typeof body.cursor?.epoch === "number" && Number.isSafeInteger(body.cursor.epoch)
								? body.cursor.epoch
								: lastEpoch;
						const bodyConv =
							typeof body.conversationId === "number" || typeof body.conversationId === "string"
								? String(body.conversationId)
								: activeConversationId;
						const reset =
							head !== lastHead ||
							epoch !== lastEpoch ||
							bodyConv !== activeConversationId ||
							!partialText.startsWith(lastPartialText);
						const delta = reset ? partialText : partialText.slice(lastPartialText.length);
						const streamingChanged = streaming !== lastStreaming;
						lastPartialText = partialText;
						lastStreaming = streaming;
						lastHead = head;
						lastEpoch = epoch;
						if (delta.length === 0 && !reset && !streamingChanged) return;
						seq += 1;
						notifyListeners({
							seq,
							delta,
							partialText,
							streaming,
							head,
							epoch,
							conversationId: bodyConv,
							reset,
						});
					}),
				),
				Effect.ignore,
				Effect.forkIn(sessionScope),
			),
		);
	};

	const threadWatchFiber = Effect.runSync(
		session.subscribe(`thread.live:${threadId}`).pipe(
			Stream.runForEach((frame) =>
				Effect.sync(() => {
					if (closed) return;
					const body = parseLiveBody(frame.body) as {
						readonly kind?: unknown;
						readonly conversationId?: unknown;
					} | null;
					if (
						body?.kind === "runner.update" &&
						(typeof body.conversationId === "number" || typeof body.conversationId === "string")
					) {
						const nextConv = String(body.conversationId);
						if (nextConv !== activeConversationId) {
							startLiveSubscription(nextConv);
						}
					}
				}),
			),
			Effect.ignore,
			Effect.forkIn(sessionScope),
		),
	);

	startLiveSubscription(activeConversationId);

	const handle = async (req: Request, url: URL): Promise<Response> => {
		const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
		if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
			return json({}, 400);
		}
		const wantsSse = (req.headers.get("accept") ?? "")
			.split(",")
			.some((part) => part.trim().split(";")[0]?.trim().toLowerCase() === "text/event-stream");

		if (wantsSse) {
			let cleanup = () => {};
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					let streamClosed = false;
					let keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
					const enqueue = (text: string) => {
						if (streamClosed) return;
						try {
							controller.enqueue(textEncoder.encode(text));
						} catch {
							cleanup();
						}
					};
					const resetKeepalive = () => {
						if (keepaliveTimer !== undefined) clearTimeout(keepaliveTimer);
						if (streamClosed) return;
						keepaliveTimer = setTimeout(() => {
							enqueue(": keepalive\n\n");
							resetKeepalive();
						}, 15_000);
					};
					const listener = (frame: DeltaFrame) => {
						if (streamClosed) return;
						enqueue(`event: delta\ndata: ${JSON.stringify(frame)}\n\n`);
						resetKeepalive();
					};
					const onAbort = () => cleanup();
					const forceClose = () => {
						if (!streamClosed) {
							try {
								controller.close();
							} catch {}
						}
						cleanup();
					};
					cleanup = () => {
						if (streamClosed) return;
						streamClosed = true;
						if (keepaliveTimer !== undefined) {
							clearTimeout(keepaliveTimer);
							keepaliveTimer = undefined;
						}
						listeners.delete(listener);
						activeClosers.delete(forceClose);
						req.signal.removeEventListener("abort", onAbort);
					};
					activeClosers.add(forceClose);
					listeners.add(listener);
					req.signal.addEventListener("abort", onAbort, { once: true });
					if (req.signal.aborted || closed) {
						forceClose();
						return;
					}
					if (seq > afterSeq && lastPartialText.length > 0) {
						listener({
							seq,
							delta: lastPartialText,
							partialText: lastPartialText,
							streaming: lastStreaming,
							head: lastHead,
							epoch: lastEpoch,
							conversationId: activeConversationId,
							reset: true,
						});
					}
					resetKeepalive();
				},
				cancel() {
					cleanup();
				},
			});
			return new Response(stream, {
				status: 200,
				headers: {
					...headers,
					"Content-Type": "text/event-stream; charset=utf-8",
					Connection: "keep-alive",
				},
			});
		}

		if (seq > afterSeq) {
			return json({
				seq,
				delta: lastPartialText,
				partialText: lastPartialText,
				streaming: lastStreaming,
				head: lastHead,
				epoch: lastEpoch,
				conversationId: activeConversationId,
				reset: true,
			});
		}

		const nextFrame = await new Promise<DeltaFrame | null>((resolve) => {
			if (closed || req.signal.aborted) {
				resolve(null);
				return;
			}
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const done = (frame: DeltaFrame | null) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				listeners.delete(listener);
				activeClosers.delete(abortWait);
				req.signal.removeEventListener("abort", abortWait);
				resolve(frame);
			};
			const listener = (frame: DeltaFrame) => done(frame);
			const abortWait = () => done(null);
			listeners.add(listener);
			activeClosers.add(abortWait);
			req.signal.addEventListener("abort", abortWait, { once: true });
			timer = setTimeout(() => done(null), 20_000);
		});

		return json(
			nextFrame ?? {
				seq,
				delta: "",
				partialText: lastPartialText,
				streaming: lastStreaming,
				head: lastHead,
				epoch: lastEpoch,
				conversationId: activeConversationId,
				reset: false,
			},
		);
	};

	const close = () => {
		if (closed) return;
		closed = true;
		for (const closer of Array.from(activeClosers)) closer();
		activeClosers.clear();
		listeners.clear();
		if (liveFiber !== undefined) {
			const f = liveFiber;
			liveFiber = undefined;
			Effect.runFork(Fiber.interrupt(f));
		}
		Effect.runFork(Fiber.interrupt(threadWatchFiber));
	};

	return { handle, close };
}
