import type { DaemonSessionService } from "@hudson/runner/rp";
import type { HudsonLiveViewState, ThreadEngineService } from "@hudson/runner/types";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const FLUSH_WINDOW = "40 millis";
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

export const forwardLiveView = (
	engine: Pick<ThreadEngineService, "subscribeLive" | "getLiveState">,
	session: Pick<DaemonSessionService, "notify">,
	redact: (text: string) => string,
	publishSummary: Effect.Effect<void>,
) => {
	let lastStatus: string | undefined;
	return engine.subscribeLive().pipe(
		Stream.groupedWithin(256, FLUSH_WINDOW),
		Stream.runForEach(() =>
			Effect.gen(function* () {
				const state = yield* engine.getLiveState();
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
				if (lastStatus === status) return;
				yield* publishSummary;
				lastStatus = status;
			}),
		),
		Effect.forkScoped,
	);
};
