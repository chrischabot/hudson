import { ThreadId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";

const text = Schema.String,
	int = Schema.Int,
	nullable = Schema.NullOr(text);
const assignments = Schema.Struct({
	mission_id: text,
	generation: int,
	role: text,
	barrier_id: nullable,
	run_id: nullable,
	contract_json: text,
	active: int,
});
const receipts = Schema.Struct({
	event_key: text,
	digest: text,
	generation: int,
	admitted_ms: int,
});
const barriers = Schema.Struct({
	barrier_id: text,
	generation: int,
	parent_task_id: int,
	deadline_ms: int,
	sealed: int,
});
const intents = Schema.Struct({
	request_id: text,
	signature: text,
	command_json: text,
	accepted: int,
});
const reports = Schema.Struct({
	request_id: text,
	command_json: text,
	state: text,
	response_json: nullable,
});
const terminals = Schema.Struct({
	request_id: text,
	mission_id: text,
	generation: int,
	role: text,
	outcome: text,
	summary: text,
	evidence_digest: text,
	state: text,
	command_json: nullable,
});
const pending = Schema.Struct({
	request_id: text,
	request_digest: text,
	delivery_id: text,
	kind: text,
	priority: int,
	interactive: int,
	sender_json: text,
	payload_json: text,
	received_ms: int,
});
export const MissionCarry = Schema.Struct({
	threadId: ThreadId,
	staffId: Schema.optionalKey(nullable),
	role: text,
	title: text,
	kind: text,
	projectId: text,
	homeHostId: text,
	activeConversation: int,
	assignments: Schema.Array(assignments),
	receipts: Schema.Array(receipts),
	barriers: Schema.Array(barriers),
	intents: Schema.Array(intents),
	reports: Schema.Array(reports),
	terminals: Schema.Array(terminals),
	pending: Schema.Array(pending),
	deadline: Schema.NullOr(int),
});
export type MissionCarry = typeof MissionCarry.Type;
export function takeMissionCarry(tx: SqliteReadSyncTx, thread: string, home: string) {
	const t = tx.get<{
		role: string;
		title: string;
		kind: string;
		project_id: string;
		active_conversation_id: number;
		staff_id: string | null;
	}>(
		"SELECT role,title,kind,staff_id,coalesce(project_id,account_id) AS project_id,active_conversation_id FROM threads WHERE thread_id=? AND placement_state='migrating_out'",
		thread,
	);
	if (!t) throw new Error("Missing migrating thread");
	return Schema.decodeUnknownSync(MissionCarry)({
		threadId: thread,
		role: t.role,
		staffId: t.staff_id,
		title: t.title,
		kind: t.kind,
		projectId: t.project_id,
		homeHostId: home,
		activeConversation: t.active_conversation_id,
		assignments: tx.all(
			"SELECT * FROM host_mission_assignments WHERE thread_id=? AND project_id=?",
			thread,
			t.project_id,
		),
		receipts: tx.all("SELECT * FROM host_mission_receipts WHERE thread_id=?", thread),
		barriers: tx.all("SELECT * FROM host_mission_barriers WHERE thread_id=?", thread),
		intents: tx.all(
			"SELECT i.* FROM host_mission_tool_intents i JOIN host_mission_reports r USING(request_id) WHERE r.thread_id=? UNION SELECT i.* FROM host_mission_tool_intents i JOIN host_mission_barriers b ON b.barrier_id=json_extract(i.command_json,'$.barrierId') WHERE b.thread_id=?",
			thread,
			thread,
		),
		reports: tx.all("SELECT * FROM host_mission_reports WHERE thread_id=?", thread),
		terminals: tx.all("SELECT * FROM host_mission_terminals WHERE thread_id=?", thread),
		pending: tx.all(
			"SELECT * FROM deliveries WHERE thread_id=? AND state IN ('pending','held','handed','received') ORDER BY seq",
			thread,
		),
		deadline:
			tx.get<{ wake_at_ms: number | null }>(
				"SELECT wake_at_ms FROM runner_deadlines WHERE thread_id=?",
				thread,
			)?.wake_at_ms ?? null,
	});
}
const put = (
	tx: SqliteSyncTx,
	table: string,
	row: Record<string, string | number | null>,
	conflict: string,
) => {
	const columns = Object.keys(row);
	tx.run(
		`INSERT INTO ${table}(${columns}) VALUES(${columns.map(() => "?")}) ON CONFLICT${conflict}`,
		...Object.values(row),
	);
};
export function installMissionCarry(tx: SqliteSyncTx, c: MissionCarry, epoch: number, now: number) {
	const thread_id = c.threadId;
	const owner = { thread_id, project_id: c.projectId, home_host_id: c.homeHostId };
	for (const a of c.assignments)
		put(
			tx,
			"host_mission_assignments",
			{ ...a, ...owner },
			"(thread_id,mission_id,generation) DO UPDATE SET active=excluded.active",
		);
	for (const r of c.receipts)
		put(
			tx,
			"host_mission_receipts",
			{ ...r, thread_id, epoch },
			"(event_key) DO UPDATE SET epoch=excluded.epoch WHERE thread_id=excluded.thread_id AND digest=excluded.digest",
		);
	for (const b of c.barriers)
		put(
			tx,
			"host_mission_barriers",
			{ ...b, thread_id },
			"(barrier_id) DO UPDATE SET sealed=excluded.sealed WHERE thread_id=excluded.thread_id",
		);
	for (const i of c.intents)
		put(
			tx,
			"host_mission_tool_intents",
			i,
			"(request_id) DO UPDATE SET accepted=excluded.accepted WHERE signature=excluded.signature",
		);
	for (const r of c.reports)
		put(
			tx,
			"host_mission_reports",
			{ ...r, ...owner, epoch },
			"(request_id) DO UPDATE SET epoch=excluded.epoch,state=excluded.state,response_json=excluded.response_json WHERE thread_id=excluded.thread_id",
		);
	for (const t of c.terminals)
		put(
			tx,
			"host_mission_terminals",
			{
				...t,
				...owner,
				epoch,
				command_json:
					t.command_json && t.role !== "mission"
						? JSON.stringify({ ...JSON.parse(t.command_json), childEpoch: epoch })
						: null,
			},
			"(request_id) DO UPDATE SET epoch=excluded.epoch,state=excluded.state,command_json=excluded.command_json WHERE thread_id=excluded.thread_id",
		);
	for (const d of c.pending)
		put(
			tx,
			"deliveries",
			{ ...d, thread_id, state: "pending", placement_epoch: epoch, updated_ms: now },
			"(thread_id,request_id) DO UPDATE SET state='pending',placement_epoch=excluded.placement_epoch WHERE request_digest=excluded.request_digest AND state NOT IN ('settled','withdrawn')",
		);
	tx.run(
		"INSERT INTO runner_deadlines VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET placement_epoch=excluded.placement_epoch,wake_at_ms=excluded.wake_at_ms",
		thread_id,
		epoch,
		c.deadline ?? now,
	);
}
