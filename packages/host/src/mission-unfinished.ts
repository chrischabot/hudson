import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { admitDeliverySync } from "./deliveries.ts";

export const UNFINISHED_LIMIT = 3;

interface Ended {
	readonly request_id: string;
	readonly thread_id: string;
	readonly home_host_id: string;
	readonly epoch: number;
	readonly mission_id: string;
	readonly generation: number;
}

export const timesUnfinished = (tx: SqliteReadSyncTx, ended: Ended): number =>
	tx.get<{ n: number }>(
		"SELECT count(*) AS n FROM host_mission_terminals WHERE thread_id=? AND mission_id=? AND generation=? AND state='refused'",
		ended.thread_id,
		ended.mission_id,
		ended.generation,
	)?.n ?? 0;

// invariant(mission-control-11): a coordinator that stops before its team is done is told what is missing and what came back. It is asked a few times, then the work ends as partial, so nothing waits in silence and nothing loops.
export function askToFinish(
	tx: SqliteSyncTx,
	ended: Ended,
	missing: string,
	returns: unknown,
	now: number,
): void {
	if (
		!tx.run(
			"UPDATE host_mission_terminals SET state='refused' WHERE request_id=? AND state='ready'",
			ended.request_id,
		).changes
	)
		return;
	admitDeliverySync(
		tx,
		{
			threadId: ended.thread_id,
			placementEpoch: ended.epoch,
			requestId: `${ended.request_id}:unfinished`,
			kind: "message",
			sender: { type: "service", id: ended.home_host_id },
			payload: {
				content: [
					{ type: "text", text: `${missing}\n\nWhat came back so far:\n${canonicalJson(returns)}` },
				],
				data: {
					missionId: ended.mission_id,
					generation: ended.generation,
					kind: "unfinished",
				},
			},
		},
		now,
	);
}
