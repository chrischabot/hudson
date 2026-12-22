import {
	followThreadEntries,
	roomTranscriptEntries,
	type SspSession,
	type TranscriptEntry,
} from "@hudson/client";
import type { OwnerRoom } from "@hudson/platform";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HudsonAppController } from "./shell.ts";

const DeltaPayloadSchema = Schema.Struct({
	seq: Schema.Int,
	delta: Schema.String,
	partialText: Schema.optionalKey(Schema.String),
	streaming: Schema.Boolean,
	head: Schema.optionalKey(Schema.Int),
	epoch: Schema.optionalKey(Schema.Int),
	conversationId: Schema.optionalKey(Schema.String),
	reset: Schema.optionalKey(Schema.Boolean),
});

type DeltaPayload = typeof DeltaPayloadSchema.Type;
const decodeDelta = Schema.decodeUnknownOption(DeltaPayloadSchema);

export function clearCommittedStreamingTail(
	controller: Pick<HudsonAppController, "clearStreamingTail">,
	threadId: string,
	entries: readonly TranscriptEntry[],
): void {
	if (entries.some((entry) => entry.kind === "assistant" || entry.kind === "hudson.run_end")) {
		controller.clearStreamingTail(threadId);
	}
}

function applyRoomDeltaFrame(
	controller: Pick<HudsonAppController, "appendStreamingToken" | "clearStreamingTail">,
	threadId: string,
	frame: DeltaPayload,
): void {
	if (frame.reset) {
		controller.clearStreamingTail(threadId);
	}
	if (frame.delta.length > 0) {
		const rowKey = `live-${frame.conversationId ?? "1"}-${frame.head ?? 0}`;
		controller.appendStreamingToken(threadId, frame.delta, {
			rowKey,
			streaming: frame.streaming,
		});
	}
}

function createRoomDeltaFollower(options: {
	readonly room: Pick<OwnerRoom, "authorizedFetch">;
	readonly controller: Pick<HudsonAppController, "appendStreamingToken" | "clearStreamingTail">;
	readonly threadId: string;
	readonly appScope: Scope.Scope;
	readonly signal: AbortSignal;
}) {
	const { room, controller, threadId, appScope, signal } = options;
	let seq = 0;
	let unsupported = false;
	let activeFiber: Fiber.Fiber<unknown, unknown> | undefined;
	let loopAbort: AbortController | undefined;

	const processJsonText = (raw: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return;
		}
		const decoded = decodeDelta(parsed);
		if (decoded._tag === "None") return;
		seq = Math.max(seq, decoded.value.seq);
		applyRoomDeltaFrame(controller, threadId, decoded.value);
	};

	const runLoop = (abortSignal: AbortSignal) =>
		Effect.promise(async () => {
			let failures = 0;
			while (!abortSignal.aborted && !unsupported) {
				try {
					const response = await room.authorizedFetch(`/room/delta?afterSeq=${seq}`, {
						method: "GET",
						headers: { accept: "text/event-stream" },
						signal: abortSignal,
					});
					if (response.status === 404 || response.status === 405 || response.status === 501) {
						unsupported = true;
						return;
					}
					if (response.status === 401 || response.status === 403) {
						await Effect.runPromise(Effect.sleep("5 seconds"), { signal: abortSignal }).catch(
							() => undefined,
						);
						continue;
					}
					if (!response.ok) {
						throw new Error(`Delta stream returned HTTP ${response.status}`);
					}
					failures = 0;
					const contentType = response.headers.get("content-type") ?? "";
					if (contentType.includes("text/event-stream") && response.body?.getReader) {
						const reader = response.body.getReader();
						const decoder = new TextDecoder("utf-8", { fatal: false });
						let buffer = "";
						try {
							while (!abortSignal.aborted) {
								const chunk = await reader.read();
								if (chunk.done) break;
								buffer += decoder.decode(chunk.value, { stream: true });
								for (;;) {
									const boundary = buffer.indexOf("\n\n");
									if (boundary < 0) break;
									const block = buffer.slice(0, boundary);
									buffer = buffer.slice(boundary + 2);
									let eventName = "";
									const dataLines: string[] = [];
									for (const line of block.split("\n")) {
										if (line.startsWith("event:")) {
											eventName = line.slice(6).trim();
										} else if (line.startsWith("data:")) {
											dataLines.push(line.slice(5).trimStart());
										}
									}
									if (eventName === "delta" && dataLines.length > 0) {
										processJsonText(dataLines.join("\n"));
									}
								}
							}
						} finally {
							try {
								await reader.cancel();
							} catch {}
						}
					} else {
						const text = await response.text();
						if (text.length > 0) processJsonText(text);
					}
				} catch {
					if (abortSignal.aborted || unsupported) return;
					const delayMs = Math.min(10_000, 250 * 2 ** Math.min(failures++, 5));
					await Effect.runPromise(Effect.sleep(`${delayMs} millis`), { signal: abortSignal }).catch(
						() => undefined,
					);
				}
			}
		});

	const start = () => {
		if (signal.aborted || unsupported || activeFiber !== undefined) return;
		const localAbort = new AbortController();
		loopAbort = localAbort;
		const combined = AbortSignal.any([signal, localAbort.signal]);
		activeFiber = Effect.runSync(runLoop(combined).pipe(Effect.ignore, Effect.forkIn(appScope)));
	};

	const stop = async () => {
		loopAbort?.abort();
		loopAbort = undefined;
		if (activeFiber !== undefined) {
			const fiber = activeFiber;
			activeFiber = undefined;
			await Effect.runPromise(Fiber.interrupt(fiber));
		}
	};

	return { start, stop };
}

export function bindRoomDeliveryLoop(
	room: Pick<OwnerRoom, "events" | "authorizedFetch">,
	controller: HudsonAppController,
	threadId: string,
	appScope: Scope.Scope,
	signal: AbortSignal,
	onEvent: (event: Stream.Success<OwnerRoom["events"]>) => Promise<void>,
) {
	const follow = <A>(stream: Stream.Stream<A>, onItem: (item: A) => Promise<void>) =>
		stream.pipe(
			Stream.runForEach((item) => Effect.promise(() => onItem(item))),
			Effect.ignore,
			Effect.forkIn(appScope),
		);
	const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
	return Effect.gen(function* () {
		const deltaFollower = createRoomDeltaFollower({ room, controller, threadId, appScope, signal });
		deltaFollower.start();
		const onAbort = () => void deltaFollower.stop();
		signal.addEventListener("abort", onAbort, { once: true });
		let events: Fiber.Fiber<void, never> | undefined = yield* follow(room.events, onEvent);
		yield* follow(SubscriptionRef.changes(controller.services.leases.leases), async (current) => {
			const delivery = current.get(threadId)?.delivery;
			const delivering = delivery !== undefined && delivery !== "none";
			if (!delivering) {
				await deltaFollower.stop();
				if (events) {
					const stopped = events;
					events = undefined;
					await run(Fiber.interrupt(stopped));
				}
			} else {
				deltaFollower.start();
				if (!events) events = await run(follow(room.events, onEvent));
			}
		});
	});
}

interface LiveFrameBody {
	readonly kind?: unknown;
	readonly conversationId?: unknown;
	readonly activeConversation?: unknown;
	readonly streaming?: unknown;
	readonly partialText?: unknown;
	readonly cursor?: { readonly epoch?: unknown; readonly head?: unknown };
}

function parseLiveFrameBody(raw: unknown): LiveFrameBody | null {
	let parsed = raw;
	try {
		if (raw instanceof Uint8Array) parsed = JSON.parse(new TextDecoder().decode(raw));
		else if (typeof raw === "string") parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	return parsed !== null && typeof parsed === "object" ? (parsed as LiveFrameBody) : null;
}

const safeInt = (v: unknown, fallback: number): number =>
	typeof v === "number" && Number.isSafeInteger(v) ? v : fallback;

const interruptRef = (current: Fiber.Fiber<unknown, unknown> | undefined) => {
	if (current !== undefined) Effect.runFork(Fiber.interrupt(current));
	return undefined;
};

export function followSspStreamingThread(options: {
	readonly session: SspSession;
	readonly controller: HudsonAppController;
	readonly threadId: string;
	readonly initialConversationId: string;
	readonly initialHead: number;
	readonly scope: Scope.Scope;
}): Effect.Effect<void> {
	const { session, controller, threadId, initialConversationId, initialHead, scope } = options;
	return Effect.gen(function* () {
		let activeConv = initialConversationId;
		let lastPartialText = "";
		let lastHead = initialHead;
		let lastEpoch = 0;
		let liveFiber: Fiber.Fiber<unknown, unknown> | undefined;

		const startLive = (convId: string) => {
			liveFiber = interruptRef(liveFiber);
			activeConv = convId;
			liveFiber = Effect.runSync(
				session.subscribe(`conversation:${threadId}:${convId}`).pipe(
					Stream.runForEach((frame) =>
						Effect.sync(() => {
							const body = parseLiveFrameBody(frame.body);
							if (body?.kind !== "live") return;
							const partialText = typeof body.partialText === "string" ? body.partialText : "";
							const head = safeInt(body.cursor?.head, lastHead);
							const epoch = safeInt(body.cursor?.epoch, lastEpoch);
							const conv =
								typeof body.conversationId === "number" || typeof body.conversationId === "string"
									? String(body.conversationId)
									: activeConv;
							const reset =
								head !== lastHead ||
								epoch !== lastEpoch ||
								conv !== activeConv ||
								!partialText.startsWith(lastPartialText);
							if (reset) controller.clearStreamingTail(threadId);
							const delta = reset ? partialText : partialText.slice(lastPartialText.length);
							lastPartialText = partialText;
							lastHead = head;
							lastEpoch = epoch;
							if (delta.length > 0) {
								controller.appendStreamingToken(threadId, delta, {
									rowKey: `live-${conv}-${head}`,
									streaming: body.streaming === true,
								});
							}
						}),
					),
					Effect.ignore,
					Effect.forkIn(scope),
				),
			);
		};

		startLive(activeConv);
		const watchThread = session.subscribe(`thread.committed:${threadId}`).pipe(
			Stream.runForEach((frame) =>
				Effect.sync(() => {
					const body = parseLiveFrameBody(frame.body);
					const next = body?.activeConversation;
					if (
						(typeof next === "number" || typeof next === "string") &&
						String(next) !== activeConv
					) {
						controller.clearStreamingTail(threadId);
						startLive(String(next));
					}
				}),
			),
		);
		const watchEntries = followThreadEntries(session, {
			thread: threadId,
			after: initialHead,
		}).pipe(
			Stream.runForEach((batch) =>
				Effect.gen(function* () {
					if (batch.entries.length === 0) return;
					const decoded = roomTranscriptEntries(batch.entries, { missionReportsApart: true });
					yield* controller.ingestThreadEntries(threadId, decoded);
					clearCommittedStreamingTail(controller, threadId, decoded);
				}),
			),
		);
		yield* Effect.all([watchThread, watchEntries], { concurrency: "unbounded" }).pipe(
			Effect.ignore,
			Effect.ensuring(
				Effect.sync(() => {
					liveFiber = interruptRef(liveFiber);
				}),
			),
		);
	});
}
