import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
export const missionTables = [
	`CREATE TABLE IF NOT EXISTS host_mission_moves(id TEXT PRIMARY KEY,project TEXT NOT NULL,thread TEXT NOT NULL,source TEXT NOT NULL,target TEXT NOT NULL,epoch INTEGER NOT NULL,state TEXT NOT NULL,header TEXT,exclusions TEXT NOT NULL,due_ms INTEGER NOT NULL DEFAULT 0,last_error TEXT) STRICT`,
	`CREATE UNIQUE INDEX IF NOT EXISTS host_mission_move_active ON host_mission_moves(thread) WHERE state NOT IN ('complete','cancelled')`,
	`CREATE INDEX IF NOT EXISTS idx_host_mission_moves_due ON host_mission_moves(source, due_ms) WHERE state IN ('preparing','sending','released','cancelling') OR (state='cancelled' AND last_error IS NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS host_mission_barriers(barrier_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,generation INTEGER NOT NULL,parent_task_id INTEGER NOT NULL,deadline_ms INTEGER NOT NULL,sealed INTEGER NOT NULL) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_tool_intents(request_id TEXT PRIMARY KEY,signature TEXT NOT NULL,command_json TEXT NOT NULL CHECK(json_valid(command_json)),accepted INTEGER NOT NULL DEFAULT 0) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_terminals(request_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,project_id TEXT NOT NULL,home_host_id TEXT NOT NULL,epoch INTEGER NOT NULL,mission_id TEXT NOT NULL,generation INTEGER NOT NULL,role TEXT NOT NULL,outcome TEXT NOT NULL,summary TEXT NOT NULL,evidence_digest TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'ready',due_ms INTEGER NOT NULL DEFAULT 0,command_json TEXT) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_host_mission_terminals_due ON host_mission_terminals(state, due_ms, request_id)`,
	`CREATE INDEX IF NOT EXISTS idx_host_mission_terminals_worker_run ON host_mission_terminals(thread_id,project_id,json_extract(command_json,'$.childRunId')) WHERE command_json IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS host_mission_run_fences(project_id TEXT NOT NULL,mission_id TEXT NOT NULL,thread_id TEXT NOT NULL,generation INTEGER NOT NULL,run_id TEXT NOT NULL,PRIMARY KEY(project_id,mission_id,thread_id,generation,run_id)) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_fences(project_id TEXT NOT NULL,mission_id TEXT NOT NULL,thread_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(project_id,mission_id,thread_id)) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_receipts(event_key TEXT PRIMARY KEY,digest TEXT NOT NULL,thread_id TEXT NOT NULL,generation INTEGER NOT NULL,epoch INTEGER NOT NULL,admitted_ms INTEGER NOT NULL) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_assignments(thread_id TEXT NOT NULL,mission_id TEXT NOT NULL,generation INTEGER NOT NULL,project_id TEXT NOT NULL,home_host_id TEXT NOT NULL,role TEXT NOT NULL,barrier_id TEXT,run_id TEXT,contract_json TEXT NOT NULL CHECK(json_valid(contract_json)),active INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(thread_id,mission_id,generation)) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_mission_reports(request_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,project_id TEXT NOT NULL,home_host_id TEXT NOT NULL,epoch INTEGER NOT NULL,command_json TEXT NOT NULL CHECK(json_valid(command_json)),state TEXT NOT NULL DEFAULT 'ready',response_json TEXT,due_ms INTEGER NOT NULL DEFAULT 0) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_host_mission_reports_due ON host_mission_reports(state, due_ms, request_id)`,
] as const;

export const hasMemberTerminal = (
	tx: SqliteReadSyncTx,
	threadId: string,
	projectId: string,
	runId: string,
) =>
	tx.get(
		"SELECT 1 FROM host_mission_terminals WHERE thread_id=? AND project_id=? AND command_json IS NOT NULL AND json_extract(command_json,'$.childRunId')=? LIMIT 1",
		threadId,
		projectId,
		runId,
	) !== undefined;
