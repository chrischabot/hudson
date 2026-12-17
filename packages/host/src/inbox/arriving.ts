import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HostEdgeUplinkService } from "../uplink.ts";

const WINDOW_MS = 5_000;
const MANY = 40;

export type ArrivingUplink = HostEdgeUplinkService & {
	readonly arriving: (now: number) => boolean;
};

// invariant(mission-control-journeys): while messages pour in faster than they can be read, nobody is told they are caught up. The Inbox is told once when it starts and once when it is over.
export function makeArrivals(changed: (now: number) => void) {
	let times: number[] = [];
	let telling = false;
	const arriving = (now: number) => {
		times = times.filter((at) => now - at < WINDOW_MS);
		return times.length >= MANY;
	};
	const tell = Effect.gen(function* () {
		changed(yield* Clock.currentTimeMillis);
		while (arriving(yield* Clock.currentTimeMillis)) yield* Effect.sleep(1_000);
		telling = false;
		changed(yield* Clock.currentTimeMillis);
	});
	const note = Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		times = [...times.slice(1 - MANY), now];
		if (telling || !arriving(now)) return;
		telling = true;
		yield* Effect.forkDetach(tell);
	});
	return { arriving, note };
}
