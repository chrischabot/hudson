import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { applyMissionCommand } from "./missions.ts";
import { changeBrief, type JobRow } from "./reviews.ts";

export const orchestratorOf = (tx: SqliteReadSyncTx, scope: string) =>
	tx.get<{ thread: string; host: string }>(
		"SELECT s.thread_id AS thread,p.host_id AS host FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.role='ops' AND s.active=1 LIMIT 1",
		scope,
	);

// invariant(mission-control-11): requested changes go to the project's orchestrator as one mission; they never reach a worker directly and grant nothing beyond that mission.
export function dispatchChanges(
	tx: SqliteSyncTx,
	row: JobRow & { readonly mission_id: string },
	ops: { readonly thread: string; readonly host: string },
	homeHostId: string,
	now: number,
): void {
	const scope = row.source;
	const audience = ["owner", scope.startsWith("acct_") ? "chief" : "manager"];
	const brief = changeBrief(row);
	applyMissionCommand(
		tx,
		{
			grant: {
				issuer: homeHostId,
				hostId: homeHostId,
				homeEpoch: 1,
				projectId: scope,
				threadId: ops.thread,
				actorId: ops.thread,
				seat: "system",
				allowedOps: ["mission_dispatch"],
				audience,
			},
			op: "mission_dispatch",
			requestId: row.job_id,
			args: {
				missionId: row.mission_id,
				missionThreadId: `thr_${row.mission_id}`,
				opsThreadId: ops.thread,
				causeKey: `changes:${row.job_id}`,
				brief: brief.split("\n", 1)[0],
				targetHostId: ops.host,
				audience,
			},
		},
		now,
		undefined,
		brief,
	);
}
