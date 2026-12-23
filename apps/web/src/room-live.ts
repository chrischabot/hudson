import type { TransportError } from "@hudson/client/errors";
import { ROOM_LIVE_IDLE, type RoomLiveView, roomLiveFrame } from "@hudson/client/room-live";
import type { SspSession } from "@hudson/client/ssp-session";
import { PartialUiView } from "@hudson/shared/ui-spec-stream";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const KEEPALIVE_MS = 15_000;
const LIFETIME_MS = 10 * 60_000;
const LiveNotice = Schema.Struct({
	kind: Schema.Literal("runner.update"),
	class: Schema.Literal("live"),
	conversationId: Schema.Int,
});
const LiveView = Schema.Struct({
	kind: Schema.Literal("live"),
	cursor: Schema.Struct({ head: Schema.Int }),
	streaming: Schema.Boolean,
	activeToolCount: Schema.Number,
	activeRunTaskId: Schema.optionalKey(Schema.Number),
	partialText: Schema.String,
	partialThinking: Schema.String,
	partialViews: Schema.Array(PartialUiView),
});
const decodeNotice = Schema.decodeUnknownOption(LiveNotice);
const decodeView = Schema.decodeUnknownOption(LiveView);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const parsed = (body: unknown): unknown => {
	if (!(body instanceof Uint8Array)) return body;
	try {
		return JSON.parse(decoder.decode(body));
	} catch {
		return undefined;
	}
};

const liveViews = (
	session: Pick<SspSession, "subscribe">,
	threadId: string,
	conversation: Effect.Effect<number>,
): Stream.Stream<RoomLiveView, TransportError> =>
	Stream.merge(
		Stream.fromEffect(conversation),
		session.subscribe(`thread:${threadId}`).pipe(
			Stream.flatMap(({ body }) =>
				Option.match(decodeNotice(parsed(body)), {
					onNone: () => Stream.empty,
					onSome: (notice) => Stream.succeed(notice.conversationId),
				}),
			),
		),
	).pipe(
		Stream.changes,
		Stream.switchMap((conversationId) =>
			session.subscribe(`conversation:${threadId}:${conversationId}`),
		),
		Stream.flatMap(({ body }) =>
			Option.match(decodeView(parsed(body)), {
				onNone: () => Stream.empty,
				onSome: (view) =>
					Stream.succeed<RoomLiveView>({
						head: view.cursor.head,
						running: view.activeRunTaskId !== undefined || view.activeToolCount > 0,
						streaming: view.streaming,
						text: view.partialText,
						thinking: view.partialThinking,
						views: view.partialViews,
					}),
			}),
		),
	);

export function roomLive(deps: {
	readonly session: Pick<SspSession, "subscribe">;
	readonly threadId: string;
	readonly conversation: () => Promise<number>;
	readonly seatHolds: () => Promise<boolean>;
	readonly headers: Readonly<Record<string, string>>;
}) {
	const open = new Set<() => void>();
	const serve = (req: Request) => {
		let latest = ROOM_LIVE_IDLE;
		let sent = ROOM_LIVE_IDLE;
		let pump = () => {};
		let stop = () => {};
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				let closed = false;
				let sending = false;
				stop = () => {
					if (closed) return;
					closed = true;
					clearInterval(keepalive);
					clearTimeout(lifetime);
					req.signal.removeEventListener("abort", stop);
					open.delete(stop);
					Effect.runFork(Fiber.interrupt(fiber));
					try {
						controller.close();
					} catch {}
				};
				const send = async () => {
					while (!closed && (controller.desiredSize ?? 0) > 0 && roomLiveFrame(sent, latest)) {
						if (!(await deps.seatHolds())) return stop();
						const next = latest;
						const frame = roomLiveFrame(sent, next);
						if (closed || !frame) return;
						sent = next;
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
					}
				};
				pump = () => {
					if (closed || sending) return;
					sending = true;
					send()
						.catch(stop)
						.finally(() => {
							sending = false;
						});
				};
				const keepalive = setInterval(() => {
					if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": here\n\n"));
				}, KEEPALIVE_MS);
				const lifetime = setTimeout(() => stop(), LIFETIME_MS);
				const fiber = Effect.runFork(
					liveViews(
						deps.session,
						deps.threadId,
						Effect.promise(() => deps.conversation()),
					).pipe(
						Stream.runForEach((view) =>
							Effect.sync(() => {
								latest = view;
								pump();
							}),
						),
						Effect.exit,
						Effect.andThen(Effect.sync(() => stop())),
					),
				);
				open.add(stop);
				req.signal.addEventListener("abort", stop, { once: true });
			},
			pull: () => pump(),
			cancel: () => stop(),
		});
		return new Response(body, {
			headers: {
				...deps.headers,
				"Content-Type": "text/event-stream; charset=utf-8",
				"X-Accel-Buffering": "no",
			},
		});
	};
	return {
		serve,
		close: () => {
			for (const stop of open) stop();
		},
	};
}
