import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { callThreadRunner } from "./runner-call.ts";

type RunnerCallDeps = Parameters<typeof callThreadRunner>[0];

const lastSavedEntry = (deps: RunnerCallDeps, threadId: string) =>
	deps.store
		.read((tx) =>
			tx.get<{ readonly last_entry_id: number }>(
				`SELECT t.last_entry_id FROM threads t
				 JOIN kv u ON u.key = 'runner_unloading:' || t.thread_id
				 WHERE t.thread_id = ? AND t.placement_state = 'here' AND t.last_entry_id IS NOT NULL
				   AND t.lifecycle IN ('live', 'active', 'parked', 'archived')
				   AND json_extract(u.value_json, '$.cleanClose') = 1
				   AND json_extract(u.value_json, '$.runnerInstanceId') = (
				     SELECT r.runner_instance_id FROM runners r
				     WHERE r.thread_id = t.thread_id AND r.mode = 'work' ORDER BY r.started_ms DESC LIMIT 1)
				   AND NOT EXISTS(SELECT 1 FROM deliveries d
				     WHERE d.thread_id = t.thread_id AND d.state IN ('pending', 'handed'))`,
				threadId,
			),
		)
		.pipe(Effect.mapError(mapStoreErr));

// invariant(SYS-30): a page left open asks for newer entries every few seconds, so a question the closed runner has already answered must not start that runner again.
export const readThreadEntries = (deps: RunnerCallDeps, params: Record<string, unknown>) =>
	Effect.gen(function* () {
		const threadId = String(params.thread);
		const newest = params.conversation === "active" && params.before === undefined;
		const nothingNewer = Effect.gen(function* () {
			const saved = newest ? yield* lastSavedEntry(deps, threadId) : undefined;
			return saved && Number(params.after ?? 0) >= saved.last_entry_id
				? { entries: [], before: null, more: false }
				: undefined;
		});
		return (
			(yield* nothingNewer) ??
			(yield* callThreadRunner(deps, threadId, "thread.entries", params, nothingNewer))
		);
	});
