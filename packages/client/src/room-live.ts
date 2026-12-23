import { EMPTY_UI_SPEC_PREFIX, type PartialUiView } from "@hudson/shared/ui-spec-stream";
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

const Parts = Schema.Record(Schema.String, Schema.Unknown);
type Parts = typeof Parts.Type;

const ViewGrowth = Schema.Struct({
	callId: Schema.String,
	fresh: Schema.Boolean,
	title: Schema.optionalKey(Schema.String),
	summary: Schema.optionalKey(Schema.String),
	root: Schema.optionalKey(Schema.String),
	state: Schema.optionalKey(Parts),
	elements: Schema.optionalKey(Parts),
});
type ViewGrowth = typeof ViewGrowth.Type;

const RoomLiveFrame = Schema.Struct({
	head: Schema.Int,
	running: Schema.Boolean,
	streaming: Schema.Boolean,
	text: Schema.optionalKey(TextSplice),
	thinking: Schema.optionalKey(TextSplice),
	views: Schema.optionalKey(Schema.Array(ViewGrowth)),
});

export interface RoomLiveView {
	readonly head: number;
	readonly running: boolean;
	readonly streaming: boolean;
	readonly text: string;
	readonly thinking: string;
	readonly views: readonly PartialUiView[];
}

export const ROOM_LIVE_IDLE: RoomLiveView = {
	head: 0,
	running: false,
	streaming: false,
	text: "",
	thinking: "",
	views: [],
};

const spliceBetween = (before: string, after: string): TextSplice | undefined => {
	if (before === after) return undefined;
	if (after.startsWith(before)) return { keep: before.length, add: after.slice(before.length) };
	const limit = Math.min(before.length, after.length);
	let keep = 0;
	while (keep < limit && before.charCodeAt(keep) === after.charCodeAt(keep)) keep += 1;
	return { keep, add: after.slice(keep) };
};

const addedParts = (before: Parts, after: Parts): Parts | undefined => {
	for (const [key, value] of Object.entries(before))
		if (!Object.hasOwn(after, key) || JSON.stringify(after[key]) !== JSON.stringify(value))
			return undefined;
	return Object.fromEntries(Object.entries(after).filter(([key]) => !Object.hasOwn(before, key)));
};

const viewGrowth = (known: PartialUiView | undefined, view: PartialUiView): ViewGrowth => {
	const { callId, title, summary, root } = view;
	const state = known && addedParts(known.state, view.state);
	const elements = known && addedParts(known.elements, view.elements);
	if (!known || !state || !elements) return { ...view, fresh: true };
	return {
		callId,
		fresh: false,
		...(title === known.title ? {} : { title }),
		...(summary === known.summary ? {} : { summary }),
		...(root === known.root ? {} : { root }),
		...(Object.keys(state).length > 0 ? { state } : {}),
		...(Object.keys(elements).length > 0 ? { elements } : {}),
	};
};

const viewsBetween = (
	before: readonly PartialUiView[],
	after: readonly PartialUiView[],
): readonly ViewGrowth[] | undefined => {
	const growth = after.map((view) =>
		viewGrowth(
			before.find(({ callId }) => callId === view.callId),
			view,
		),
	);
	const unchanged =
		before.length === after.length &&
		growth.every(
			(view, at) =>
				view.callId === before[at]?.callId && !view.fresh && Object.keys(view).length === 2,
		);
	return unchanged ? undefined : growth;
};

export const roomLiveFrame = (
	before: RoomLiveView,
	after: RoomLiveView,
): typeof RoomLiveFrame.Type | undefined => {
	const text = spliceBetween(before.text, after.text);
	const thinking = spliceBetween(before.thinking, after.thinking);
	const views = viewsBetween(before.views, after.views);
	if (
		!text &&
		!thinking &&
		!views &&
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
		...(views ? { views } : {}),
	};
};

const spliced = (before: string, splice: TextSplice | undefined) =>
	splice ? before.slice(0, splice.keep) + splice.add : before;

const grown = (
	before: readonly PartialUiView[],
	growth: readonly ViewGrowth[] | undefined,
): readonly PartialUiView[] | undefined => {
	if (!growth) return before;
	const views: PartialUiView[] = [];
	for (const { fresh, callId, state, elements, ...texts } of growth) {
		const known = fresh
			? EMPTY_UI_SPEC_PREFIX
			: before.find((candidate) => candidate.callId === callId);
		if (!known) return undefined;
		views.push({
			...known,
			...texts,
			callId,
			state: state ? { ...known.state, ...state } : known.state,
			elements: elements ? { ...known.elements, ...elements } : known.elements,
		});
	}
	return views;
};

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(RoomLiveFrame));

const applyRoomLiveFrame = (before: RoomLiveView, data: string): RoomLiveView | undefined => {
	const frame = Option.getOrUndefined(decodeFrame(data));
	const views = frame && grown(before.views, frame.views);
	if (
		!frame ||
		!views ||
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
		views,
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
