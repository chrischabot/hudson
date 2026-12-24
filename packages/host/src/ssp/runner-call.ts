import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { SspDeps } from "./context.ts";

const READ_METHODS = new Set(["thread.entries", "thread.search", "thread.rewind.preview"]);
const SLOW_START_MS = 20_000;

export const callThreadRunner = (
	deps: Pick<SspDeps, "store" | "rpListener" | "runners" | "awaitRunner" | "options">,
	threadId: string,
	method: string,
	params: Record<string, unknown>,
	answerOnceClosed: Effect.Effect<
		Record<string, unknown> | undefined,
		HostCallError
	> = Effect.undefined,
) => {
	const read = READ_METHODS.has(method);
	const startedRunner = Effect.gen(function* () {
		const until = (yield* Clock.currentTimeMillis) + SLOW_START_MS;
		while (true) {
			const conn = yield* deps.awaitRunner(threadId, true);
			if (conn || (yield* Clock.currentTimeMillis) >= until) return conn;
			const runner = yield* deps.runners
				.getActiveRunner(threadId)
				.pipe(Effect.mapError(mapStoreErr));
			if (runner?.state !== "spawning") return deps.rpListener.getConnectionForThread(threadId);
		}
	});
	const connect = Effect.gen(function* () {
		const row = yield* deps.store
			.read((tx) =>
				tx.get<{ directory_path: string; placement_epoch: number }>(
					"SELECT directory_path,placement_epoch FROM threads WHERE thread_id=? AND placement_state='here' AND lifecycle IN ('live','active','parked','archived')",
					threadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		if (!row)
			return yield* new HostCallError({
				code: "unknown_thread",
				message: "Thread is unavailable here",
			});
		if (
			!deps.rpListener.getConnectionForThread(threadId) &&
			deps.options.autoSpawnRunners !== false
		)
			yield* deps.runners
				.ensureRunner({
					threadId,
					mode: "work",
					...(read ? { whileHalted: "read" as const } : {}),
					placementEpoch: row.placement_epoch,
					directoryPath: row.directory_path,
				})
				.pipe(Effect.mapError(mapStoreErr));
		const conn =
			deps.options.autoSpawnRunners === false
				? deps.rpListener.getConnectionForThread(threadId)
				: yield* startedRunner;
		if (!conn)
			return yield* new HostCallError({
				code: "unavailable",
				message: "Thread runner is offline",
			});
		return conn;
	});
	return Effect.gen(function* () {
		const conn = yield* connect;
		const response = yield* Effect.result(conn.call(method, params));
		if (response._tag === "Success") return response.success.result;
		const fault = response.failure;
		if (
			!read ||
			deps.options.autoSpawnRunners === false ||
			(!conn.isClosed() && fault.details?.runnerCode !== "closed")
		)
			return yield* fault;
		const until = (yield* Clock.currentTimeMillis) + 5000;
		while (deps.rpListener.getConnectionForThread(threadId) === conn) {
			if ((yield* Clock.currentTimeMillis) >= until) return yield* fault;
			yield* Effect.sleep(10);
		}
		const known = yield* answerOnceClosed;
		if (known) return known;
		const replacement = yield* connect;
		return (yield* replacement.call(method, params)).result;
	});
};
