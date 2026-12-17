export const WORK_ASK_OPS = ["work_find", "work_message"] as const;
export const LEADING_OPS = ["brief_update", "plan_page"] as const;

const permit = (ops: readonly string[], roles: string) =>
	ops.map(
		(op) =>
			`UPDATE executive_principals SET permissions=json_insert(permissions,'$[#]','${op}') WHERE role IN (${roles}) AND NOT EXISTS(SELECT 1 FROM json_each(permissions) WHERE value='${op}')`,
	);

export const AGENT_TABLES: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS project_agents(host_id TEXT NOT NULL,harness TEXT NOT NULL,profile_id TEXT NOT NULL,generation INTEGER NOT NULL CHECK(generation>0),body_json TEXT NOT NULL CHECK(json_valid(body_json)),observed_ms INTEGER NOT NULL,PRIMARY KEY(host_id,harness,profile_id)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS project_agent_grants(host_id TEXT NOT NULL,harness TEXT NOT NULL,profile_id TEXT NOT NULL,mission_id TEXT NOT NULL DEFAULT '',generation INTEGER NOT NULL CHECK(generation>0),granted_by TEXT NOT NULL,granted_ms INTEGER NOT NULL,expires_ms INTEGER,revoked_ms INTEGER,PRIMARY KEY(host_id,harness,profile_id,mission_id)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS project_agent_choices(stage TEXT NOT NULL CHECK(stage IN ('build','review')),family TEXT NOT NULL,host_id TEXT NOT NULL,harness TEXT NOT NULL,profile_id TEXT NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(stage,family)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS mission_plans(mission_id TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>0),show_first INTEGER NOT NULL CHECK(show_first IN (0,1)),stages_json TEXT NOT NULL CHECK(json_valid(stages_json)),updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS mission_reviews(mission_id TEXT NOT NULL,generation INTEGER NOT NULL,run_id TEXT NOT NULL,digest TEXT NOT NULL,body_json TEXT NOT NULL CHECK(json_valid(body_json)),created_ms INTEGER NOT NULL,PRIMARY KEY(mission_id,generation,run_id)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS mission_member_holds(barrier_id TEXT NOT NULL,child_thread_id TEXT NOT NULL,child_run_id TEXT NOT NULL,code TEXT NOT NULL,since_ms INTEGER NOT NULL,PRIMARY KEY(barrier_id,child_thread_id,child_run_id)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS work_review_slots(assignment_id TEXT PRIMARY KEY,slot INTEGER NOT NULL CHECK(slot>0)) STRICT",
	"CREATE TABLE IF NOT EXISTS work_asks(id TEXT NOT NULL,side TEXT NOT NULL CHECK(side IN ('asked','received')),peer_scope TEXT NOT NULL,mission_id TEXT NOT NULL,mission_name TEXT NOT NULL,asker_mission TEXT,asker_name TEXT NOT NULL,question TEXT NOT NULL,starts TEXT,starts_name TEXT,state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed','ended')),holds INTEGER CHECK(holds IN (0,1)),answer TEXT,revision INTEGER NOT NULL DEFAULT 0,shared INTEGER NOT NULL DEFAULT 0,told INTEGER NOT NULL DEFAULT 0,created_ms INTEGER NOT NULL,expires_ms INTEGER NOT NULL,due_ms INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,side)) STRICT, WITHOUT ROWID",
	"CREATE INDEX IF NOT EXISTS work_asks_starts ON work_asks(starts) WHERE state='open'",
	"CREATE TABLE IF NOT EXISTS places(id TEXT PRIMARY KEY,path_json TEXT NOT NULL CHECK(json_valid(path_json)),body_json TEXT NOT NULL CHECK(json_valid(body_json)),revision INTEGER NOT NULL CHECK(revision>0),created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS developments(id TEXT PRIMARY KEY,place_id TEXT,body_json TEXT NOT NULL CHECK(json_valid(body_json)),revision INTEGER NOT NULL CHECK(revision>0),corrects TEXT,corrected_by TEXT,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS sittings(id TEXT PRIMARY KEY,owner TEXT NOT NULL,place_id TEXT NOT NULL,source_thread TEXT NOT NULL,thread_id TEXT NOT NULL UNIQUE,who_json TEXT NOT NULL CHECK(json_valid(who_json)),pictures_left INTEGER NOT NULL DEFAULT 0 CHECK(pictures_left>=0),revision INTEGER NOT NULL DEFAULT 1,ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)),created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL,UNIQUE(owner,place_id,source_thread)) STRICT",
	"CREATE TABLE IF NOT EXISTS sitting_marks(seq INTEGER PRIMARY KEY,sitting_id TEXT NOT NULL,request_id TEXT NOT NULL,mine INTEGER NOT NULL CHECK(mine IN (0,1)),change_json TEXT NOT NULL CHECK(json_valid(change_json)),undone INTEGER NOT NULL DEFAULT 0 CHECK(undone IN (0,1)),created_ms INTEGER NOT NULL,UNIQUE(sitting_id,request_id)) STRICT",
	"CREATE TABLE IF NOT EXISTS studies(id TEXT PRIMARY KEY,sitting_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('drawing','ready','failed')),asked TEXT NOT NULL,source TEXT,detail TEXT NOT NULL DEFAULT '',digest TEXT,model TEXT,tokens INTEGER,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS study_files(digest TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('sketch','generated')),bytes BLOB NOT NULL,created_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS directions(ask_id TEXT PRIMARY KEY,place_id TEXT NOT NULL,before_goal TEXT,goal TEXT NOT NULL,keep_json TEXT NOT NULL CHECK(json_valid(keep_json)),evidence TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'sent' CHECK(state IN ('sent','taken','refused','unanswered')),detail TEXT NOT NULL DEFAULT '',created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS follows(ask_id TEXT PRIMARY KEY,place_id TEXT NOT NULL,due_ms INTEGER,state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','answered','passed','late','unanswered','dropped')),created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS document_drafts(owner TEXT PRIMARY KEY,base INTEGER NOT NULL,blocks_json TEXT NOT NULL CHECK(json_valid(blocks_json)),clashes_json TEXT NOT NULL CHECK(json_valid(clashes_json)),revision INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS document_steps(seq INTEGER PRIMARY KEY,owner TEXT NOT NULL,request_id TEXT NOT NULL,splice_json TEXT NOT NULL CHECK(json_valid(splice_json)),undone INTEGER NOT NULL DEFAULT 0 CHECK(undone IN (0,1)),created_ms INTEGER NOT NULL,UNIQUE(owner,request_id)) STRICT",
	"CREATE TABLE IF NOT EXISTS document_passages(id TEXT PRIMARY KEY,owner TEXT NOT NULL,block_id TEXT NOT NULL,text TEXT NOT NULL,asked TEXT NOT NULL,created_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS document_edits(id TEXT PRIMARY KEY,passage_id TEXT NOT NULL,find TEXT NOT NULL,put TEXT NOT NULL,why TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','taken','left')),created_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS document_trials(passage_id TEXT NOT NULL,digest TEXT NOT NULL,label TEXT NOT NULL,wording TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(passage_id,digest)) STRICT",
	"CREATE TABLE IF NOT EXISTS owner_instructions(id TEXT PRIMARY KEY,version INTEGER NOT NULL CHECK(version>0),body_json TEXT NOT NULL CHECK(json_valid(body_json)),ended_ms INTEGER,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS owner_instruction_versions(instruction_id TEXT NOT NULL,version INTEGER NOT NULL,body_json TEXT NOT NULL CHECK(json_valid(body_json)),created_ms INTEGER NOT NULL,PRIMARY KEY(instruction_id,version)) STRICT, WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS instruction_uses(decision_id TEXT PRIMARY KEY,instruction_id TEXT NOT NULL,version INTEGER NOT NULL,because TEXT NOT NULL,refused INTEGER NOT NULL DEFAULT 0 CHECK(refused IN (0,1)),created_ms INTEGER NOT NULL) STRICT",
	"CREATE INDEX IF NOT EXISTS developments_recent ON developments(updated_ms) WHERE corrected_by IS NULL",
	...permit(WORK_ASK_OPS, "'chief','manager','mission'"),
	...permit(LEADING_OPS, "'chief','manager'"),
];

export const AGENT_TABLE_NAMES = [
	"project_agents",
	"project_agent_grants",
	"project_agent_choices",
	"mission_plans",
	"mission_reviews",
	"mission_member_holds",
	"work_review_slots",
	"work_asks",
	"places",
	"developments",
	"sittings",
	"sitting_marks",
	"studies",
	"study_files",
	"directions",
	"follows",
	"document_drafts",
	"document_steps",
	"document_passages",
	"document_edits",
	"document_trials",
	"owner_instructions",
	"owner_instruction_versions",
	"instruction_uses",
] as const;
