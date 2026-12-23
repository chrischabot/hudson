import type { JsonValue } from "@hudson/protocol/canonical";
import type { DaemonSessionService } from "@hudson/runner/rp";
import type { HudsonLiveViewState, LiveViewEvent } from "@hudson/runner/types";
import type { PartialUiView } from "@hudson/shared/ui-spec-stream";
import type { RedactorService } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const FRAME_MS = 16;
const SLOWEST_FRAME_MS = 80;
const BYTES_PER_MS = 512;
const encoder = new TextEncoder();

export const liveRedaction = (redactor: Pick<RedactorService, "thread" | "threadTextStream">) => ({
	text: (text: string) => redactor.threadTextStream().push(text),
	view: (view: PartialUiView) => redactor.thread(view as JsonValue),
});
type LiveRedaction = ReturnType<typeof liveRedaction>;

export const announceLiveView = (
	state: HudsonLiveViewState,
	session: Pick<DaemonSessionService, "notify">,
	redact: LiveRedaction,
) => {
	const body = encoder.encode(
		JSON.stringify({
			kind: "live",
			...state,
			partialText: redact.text(state.partialText),
			partialThinking: redact.text(state.partialThinking),
			partialViews: state.partialViews.map(redact.view),
		}),
	);
	return session
		.notify(
			"runner.update",
			{
				conversationId: state.conversationId,
				class: "live",
				stream: "view",
				cursor: state.cursor,
				body: "value",
			},
			body,
		)
		.pipe(Effect.ignore, Effect.as(body.byteLength));
};

const pauseAfter = (sentBytes: number) =>
	Math.min(SLOWEST_FRAME_MS, Math.max(FRAME_MS, sentBytes / BYTES_PER_MS));

export const forwardLiveView = (
	engine: { readonly subscribeLive: () => Stream.Stream<LiveViewEvent> },
	session: Pick<DaemonSessionService, "notify">,
	redact: LiveRedaction,
	publishSummary: Effect.Effect<void>,
) => {
	let lastStatus: string | undefined;
	return engine.subscribeLive().pipe(
		Stream.buffer({ capacity: 1, strategy: "sliding" }),
		Stream.runForEach(({ snapshot: state }) =>
			Effect.gen(function* () {
				if (!state) return;
				const sentBytes = yield* announceLiveView(state, session, redact);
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
				yield* Effect.sleep(pauseAfter(sentBytes));
			}),
		),
		Effect.forkScoped,
	);
};
