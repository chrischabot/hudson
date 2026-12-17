import type { AgentHold } from "@hudson/protocol/agents";
import type { SqliteSyncTx } from "@hudson/store/sqlite";

const CURRENT =
	"SELECT w.barrier_id,w.child_thread_id,w.child_run_id FROM barrier_members w JOIN barriers b ON b.id=w.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE m.id=? AND m.generation=? AND m.current=1 AND w.child_thread_id=? AND w.terminal_state IS NULL ORDER BY w.rowid DESC LIMIT 1";

interface Launch {
	readonly missionId: string;
	readonly generation: number;
	readonly threadId: string;
}

export function holdLaunch(
	tx: SqliteSyncTx,
	{ generation, missionId, threadId }: Launch,
	code: AgentHold,
	now: number,
): void {
	tx.run(
		`INSERT INTO mission_member_holds(barrier_id,child_thread_id,child_run_id,code,since_ms) SELECT h.barrier_id,h.child_thread_id,h.child_run_id,?,? FROM (${CURRENT}) h WHERE true ON CONFLICT(barrier_id,child_thread_id,child_run_id) DO UPDATE SET code=excluded.code,since_ms=excluded.since_ms WHERE code<>excluded.code`,
		code,
		now,
		missionId,
		generation,
		threadId,
	);
}

export function releaseLaunch(tx: SqliteSyncTx, { threadId }: Pick<Launch, "threadId">): void {
	tx.run("DELETE FROM mission_member_holds WHERE child_thread_id=?", threadId);
}

// invariant(mission-control-11): a launch that was on its way when Hudson stopped may have arrived, so it waits for an answer before anything else is decided about it.
export function resumeLaunches(tx: SqliteSyncTx, now: number): void {
	for (const launch of tx.all<{ missionId: string; generation: number; threadId: string }>(
		"SELECT mission_id AS missionId,generation,target_thread_id AS threadId FROM mission_outbox WHERE kind='launch' AND state='leased'",
	))
		holdLaunch(tx, launch, "offline", now);
}

export function abandonLaunch(tx: SqliteSyncTx, threadId: string): void {
	tx.run(
		"UPDATE mission_outbox SET state='obsolete' WHERE kind='launch' AND state='ready' AND target_thread_id=? AND EXISTS(SELECT 1 FROM mission_member_holds WHERE child_thread_id=?)",
		threadId,
		threadId,
	);
	releaseLaunch(tx, { threadId });
}

export function retryHeldLaunches(tx: SqliteSyncTx, now: number): boolean {
	return (
		tx.run(
			"UPDATE mission_outbox SET due_ms=? WHERE kind='launch' AND state='ready' AND due_ms>? AND target_thread_id IN (SELECT child_thread_id FROM mission_member_holds)",
			now,
			now,
		).changes > 0
	);
}
