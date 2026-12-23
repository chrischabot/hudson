import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { revokeToolsTokensForThreadTx } from "./environments.ts";

export const settledExit = (
	proc: { readonly exited: Promise<number> } | undefined,
): Effect.Effect<number | undefined> =>
	proc
		? Effect.promise(() =>
				Promise.race([
					proc.exited.catch(() => undefined),
					new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
				]),
			)
		: Effect.succeed(undefined);

export function markRunnerLostTx(
	tx: SqliteSyncTx,
	nowMs: number,
	runnerInstanceId: string,
	restart = true,
): boolean {
	const runner = tx.get<{ readonly mode: string; readonly thread_id: string }>(
		"SELECT mode, thread_id FROM runners WHERE runner_instance_id = ?",
		runnerInstanceId,
	);
	const marked = tx.run(
		"UPDATE runners SET state = 'exited', updated_ms = ? WHERE runner_instance_id = ? AND state != 'exited'",
		nowMs,
		runnerInstanceId,
	);
	if (marked.changes === 0) return false;
	if (runner?.mode !== "work") return true;
	revokeToolsTokensForThreadTx(tx, runner.thread_id);
	if (restart)
		// invariant(M11/reconciliation): nobody saw this runner finish, so its turn may be unfinished; the thread starts again without waiting for a new message.
		tx.run(
			"UPDATE threads SET retry_after_ms = COALESCE(retry_after_ms, ?), updated_ms = ? WHERE thread_id = ?",
			nowMs,
			nowMs,
			runner.thread_id,
		);
	return true;
}
