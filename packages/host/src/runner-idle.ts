import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HostStoreWorkerService } from "./store.ts";

const RUNNER_IDLE_DEFAULTS = {
	"runner.idleWithoutSubscribersMs": 60_000,
	"runner.idleWithSubscribersMs": 600_000,
} as const;

export const makeIdleRunnerSweep = (input: {
	readonly store: HostStoreWorkerService;
	readonly settings: () => Effect.Effect<Readonly<Record<string, unknown>>>;
	readonly subscribers: (threadId: string) => number;
	readonly unload: (threadId: string) => Effect.Effect<boolean>;
}) => {
	const busyAtMs = new Map<string, number>();
	return Effect.gen(function* () {
		const settings = yield* input.settings();
		const limit = (key: keyof typeof RUNNER_IDLE_DEFAULTS) => {
			const value = settings[key];
			return typeof value === "number" && value >= 0 ? value : RUNNER_IDLE_DEFAULTS[key];
		};
		const nowMs = yield* Clock.currentTimeMillis;
		const idle = yield* input.store
			.read((tx) =>
				tx.all<{ readonly thread_id: string; readonly idle_since: number }>(
					`SELECT r.thread_id, max(r.started_ms, coalesce(
					   (SELECT max(d.updated_ms) FROM deliveries d WHERE d.thread_id = r.thread_id), 0)) AS idle_since
					 FROM runners r
					 WHERE r.mode = 'work' AND r.state = 'connected'
					   AND NOT EXISTS(SELECT 1 FROM deliveries d
					     WHERE d.thread_id = r.thread_id AND d.state IN ('pending', 'handed'))`,
				),
			)
			.pipe(Effect.orElseSucceed(() => []));
		const live = new Set(idle.map((row) => row.thread_id));
		for (const threadId of busyAtMs.keys()) if (!live.has(threadId)) busyAtMs.delete(threadId);
		const unloaded: string[] = [];
		for (const row of idle) {
			const since = Math.max(row.idle_since, busyAtMs.get(row.thread_id) ?? 0);
			const after =
				input.subscribers(row.thread_id) > 0
					? limit("runner.idleWithSubscribersMs")
					: limit("runner.idleWithoutSubscribersMs");
			if (nowMs - since < after) continue;
			if (yield* input.unload(row.thread_id)) {
				busyAtMs.delete(row.thread_id);
				unloaded.push(row.thread_id);
			} else busyAtMs.set(row.thread_id, nowMs);
		}
		return unloaded;
	});
};
