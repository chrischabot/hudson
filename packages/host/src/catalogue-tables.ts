import { inboxTables } from "./inbox/tables.ts";

export const catalogueTables: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS capability_records(type TEXT NOT NULL CHECK(type IN ('skill','mcp_server','oauth_grant_group')),name TEXT NOT NULL,record_id TEXT NOT NULL,enabled INTEGER NOT NULL,config_json TEXT NOT NULL CHECK(json_valid(config_json)),updated_ms INTEGER NOT NULL,PRIMARY KEY(type,name)) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS capability_history(seq INTEGER PRIMARY KEY,record_id TEXT NOT NULL UNIQUE,type TEXT NOT NULL,name TEXT NOT NULL,action TEXT NOT NULL,prior_record_id TEXT,enabled INTEGER,config_json TEXT CHECK(config_json IS NULL OR json_valid(config_json)),author_json TEXT NOT NULL CHECK(json_valid(author_json)),diff TEXT,undo_source TEXT,gesture TEXT UNIQUE,request_id TEXT NOT NULL,at_ms INTEGER NOT NULL) STRICT`,
	...inboxTables,
];
