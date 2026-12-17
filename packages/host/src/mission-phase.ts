import { channel } from "node:diagnostics_channel";
import * as Effect from "effect/Effect";

const phase = channel("hudson.mission.phase");
export function missionPhase(stage: string, requestId: string) {
	return Effect.suspend(() => {
		const pending: Promise<void>[] = [];
		phase.publish({ stage, requestId, waitUntil: (wait: Promise<void>) => pending.push(wait) });
		return pending.length
			? Effect.promise(() => Promise.all(pending)).pipe(Effect.asVoid)
			: Effect.void;
	});
}
