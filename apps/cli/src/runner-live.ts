import type { DaemonSessionService } from "@hudson/runner/rp";
import type { HudsonLiveViewState, LiveViewEvent } from "@hudson/runner/types";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const FRAME_MS = 16;
const SLOWEST_FRAME_MS = 80;
const CHARS_PER_MS = 512;
const encoder = new TextEncoder();

export const announceLiveView = (
	state: HudsonLiveViewState,
	session: Pick<DaemonSessionService, "notify">,
	redact: (text: string) => string,
) =>
	session
		.notify(
			"runner.update",
			{
				conversationId: state.conversationId,
				class: "live",
				stream: "view",
				cursor: state.cursor,
				body: "value",
			},
			encoder.encode(
				JSON.stringify({
					kind: "live",
					...state,
					partialText: redact(state.partialText),
					partialThinking: redact(state.partialThinking),
				}),
			) as Uint8Array<ArrayBuffer>,
		)
		.pipe(Effect.ignore);

const pauseAfter = (state: HudsonLiveViewState) =>
	Math.min(
		SLOWEST_FRAME_MS,
		Math.max(FRAME_MS, (state.partialText.length + state.partialThinking.length) / CHARS_PER_MS),
	);

export const forwardLiveView = (
	engine: { readonly subscribeLive: () => Stream.Stream<LiveViewEvent> },
	session: Pick<DaemonSessionService, "notify">,
	redact: (text: string) => string,
	publishSummary: Effect.Effect<void>,
) => {
	let lastStatus: string | undefined;
	return engine.subscribeLive().pipe(
		Stream.buffer({ capacity: 1, strategy: "sliding" }),
		Stream.runForEach(({ snapshot: state }) =>
			Effect.gen(function* () {
				if (!state) return;
				yield* announceLiveView(state, session, redact);
				const status = [
					state.conversationId,
					state.activeRunTaskId,
					state.activeRunTaskId === undefined ? state.cursor.head : 0,
					state.streaming,
					state.activeToolCount > 0,
					state.retrying,
					state.compacting,
					state.queuedCount,
					state.openInteractionCount,
				].join("/");
				if (lastStatus !== status) {
					yield* publishSummary;
					lastStatus = status;
				}
				yield* Effect.sleep(pauseAfter(state));
			}),
		),
		Effect.forkScoped,
	);
};
