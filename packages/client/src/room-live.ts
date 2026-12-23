import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const TextSplice = Schema.Struct({
	keep: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	add: Schema.String,
});
type TextSplice = typeof TextSplice.Type;

const RoomLiveFrame = Schema.Struct({
	head: Schema.Int,
	running: Schema.Boolean,
	streaming: Schema.Boolean,
	text: Schema.optionalKey(TextSplice),
	thinking: Schema.optionalKey(TextSplice),
});

export interface RoomLiveView {
	readonly head: number;
	readonly running: boolean;
	readonly streaming: boolean;
	readonly text: string;
	readonly thinking: string;
}

export const ROOM_LIVE_IDLE: RoomLiveView = {
	head: 0,
	running: false,
	streaming: false,
	text: "",
	thinking: "",
};

const spliceBetween = (before: string, after: string): TextSplice | undefined => {
	if (before === after) return undefined;
	if (after.startsWith(before)) return { keep: before.length, add: after.slice(before.length) };
	const limit = Math.min(before.length, after.length);
	let keep = 0;
	while (keep < limit && before.charCodeAt(keep) === after.charCodeAt(keep)) keep += 1;
	return { keep, add: after.slice(keep) };
};

export const roomLiveFrame = (
	before: RoomLiveView,
	after: RoomLiveView,
): typeof RoomLiveFrame.Type | undefined => {
	const text = spliceBetween(before.text, after.text);
	const thinking = spliceBetween(before.thinking, after.thinking);
	if (
		!text &&
		!thinking &&
		before.head === after.head &&
		before.running === after.running &&
		before.streaming === after.streaming
	)
		return undefined;
	return {
		head: after.head,
		running: after.running,
		streaming: after.streaming,
		...(text ? { text } : {}),
		...(thinking ? { thinking } : {}),
	};
};

const spliced = (before: string, splice: TextSplice | undefined) =>
	splice ? before.slice(0, splice.keep) + splice.add : before;

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(RoomLiveFrame));

const applyRoomLiveFrame = (before: RoomLiveView, data: string): RoomLiveView | undefined => {
	const frame = Option.getOrUndefined(decodeFrame(data));
	if (
		!frame ||
		(frame.text && frame.text.keep > before.text.length) ||
		(frame.thinking && frame.thinking.keep > before.thinking.length)
	)
		return undefined;
	return {
		head: frame.head,
		running: frame.running,
		streaming: frame.streaming,
		text: spliced(before.text, frame.text),
		thinking: spliced(before.thinking, frame.thinking),
	};
};

const SILENCE_MS = 40_000;
const STEADY_MS = 5_000;

async function readLive(
	body: ReadableStream<Uint8Array>,
	emit: (view: RoomLiveView) => void,
	alive: () => void,
) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let view = ROOM_LIVE_IDLE;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			alive();
			pending += decoder.decode(value, { stream: true });
			const events = pending.split("\n\n");
			pending = events.pop() ?? "";
			let changed = false;
			for (const event of events) {
				if (!event.startsWith("data: ")) continue;
				const next = applyRoomLiveFrame(view, event.slice("data: ".length));
				if (!next) return;
				view = next;
				changed = true;
			}
			if (changed) emit(view);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

export const followRoomLive = (options: {
	readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
	readonly onOnline: (listener: () => void) => () => void;
	readonly retryDelay: (failures: number) => number;
}): Stream.Stream<RoomLiveView> =>
	Stream.callback<RoomLiveView>((queue) =>
		Effect.promise(async (signal) => {
			let attempt = new AbortController();
			const stopListening = options.onOnline(() => attempt.abort());
			signal.addEventListener("abort", stopListening, { once: true });
			let failures = 0;
			while (!signal.aborted) {
				const opened = performance.now();
				attempt = new AbortController();
				const current = attempt;
				let silence: ReturnType<typeof setTimeout> | undefined;
				const alive = () => {
					clearTimeout(silence);
					silence = setTimeout(() => current.abort(), SILENCE_MS);
				};
				let refused = false;
				try {
					alive();
					const response = await options.fetch("/room/live", {
						headers: { accept: "text/event-stream" },
						signal: AbortSignal.any([signal, current.signal]),
					});
					refused = !response.ok || !response.body;
					if (response.ok && response.body)
						await readLive(
							response.body,
							(view) => {
								failures = 0;
								Queue.offerUnsafe(queue, view);
							},
							alive,
						);
				} catch {
				} finally {
					clearTimeout(silence);
				}
				if (signal.aborted) return;
				if (!refused && performance.now() - opened > STEADY_MS) continue;
				Queue.offerUnsafe(queue, ROOM_LIVE_IDLE);
				const pause = refused
					? Math.max(5_000, options.retryDelay(failures++))
					: options.retryDelay(failures++);
				await Effect.runPromise(Effect.sleep(pause), { signal }).catch(() => undefined);
			}
		}),
	);
