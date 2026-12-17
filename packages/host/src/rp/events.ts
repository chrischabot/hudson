import type { RpCall, RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

export const makeEventsHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const tools = deps.events;
	return tools
		? {
				"events.disposition.tool": (call: RpCall) =>
					tools.disposition(
						call.threadId,
						call.runnerInstanceId,
						call.placementEpoch,
						call.params,
						call.nowMs,
					),
				"events.source.tool": (call: RpCall) =>
					tools.source(call.threadId, call.runnerInstanceId, call.placementEpoch, call.params),
			}
		: {};
};
