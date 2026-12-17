import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import { HostCallError } from "./errors.ts";

const SEAT_ROLES = [
	"chief",
	"chief-of-staff",
	"manager",
	"project-manager",
	"ops",
	"mission",
	"dream",
	"staff",
];

// invariant(mission-control-11): the Chief, product managers, Ops and coordinators always run as Hudson, whatever model another tool offers. Who does a mission's work is changed on its team, never by switching one worker's tool.
const readSeat = (tx: SqliteReadSyncTx, threadId: string) =>
	tx.get<{ harness: string; seat: number; working: number }>(
		"SELECT t.harness,(t.kind IN ('chief','project') OR t.role IN (SELECT value FROM json_each(?)) OR EXISTS(SELECT 1 FROM kv WHERE key='executive_fence:'||t.thread_id)) AS seat,EXISTS(SELECT 1 FROM host_mission_assignments a WHERE a.thread_id=t.thread_id AND a.active=1) AS working FROM threads t WHERE t.thread_id=?",
		JSON.stringify(SEAT_ROLES),
		threadId,
	);

export function toolIsFixed(tx: SqliteReadSyncTx, threadId: string): boolean {
	const thread = readSeat(tx, threadId);
	return !thread || thread.seat === 1 || thread.working === 1;
}

export function refuseToolChange(tx: SqliteReadSyncTx, threadId: string, harness: string): void {
	const thread = readSeat(tx, threadId);
	if (!thread || thread.harness === harness) return;
	if (thread.seat && harness !== "native")
		throw new HostCallError({
			code: "unsupported",
			message: "This conversation always runs as Hudson. Ask it to give the work to another agent.",
		});
	if (thread.working)
		throw new HostCallError({
			code: "unsupported",
			message: "This agent is working for a team. Change who does the work from the team instead.",
		});
}

export function refuseToolMove(tx: SqliteReadSyncTx, threadId: string): void {
	const thread = tx.get<{ harness: string }>(
		"SELECT harness FROM threads WHERE thread_id=?",
		threadId,
	);
	if (thread && thread.harness !== "native")
		throw new HostCallError({
			code: "unsupported",
			message: "This agent is signed in on this computer, so its conversation has to stay here.",
		});
}
