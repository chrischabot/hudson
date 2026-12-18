import { AGENT_TABLE_NAMES, AGENT_TABLES } from "./agent-tables.ts";
import { DECISION_CARDS_DDL } from "./decision-cards.ts";
import { SHARED_REVIEW_TABLE_NAMES, SHARED_REVIEW_TABLES } from "./shared-reviews.ts";

export const REVIEW_TABLES: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS review_notes(owner TEXT NOT NULL,note_id TEXT NOT NULL,source TEXT NOT NULL,digest TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),state TEXT NOT NULL CHECK(state IN ('draft','staged','sent')),body TEXT NOT NULL,anchor_json TEXT CHECK(anchor_json IS NULL OR json_valid(anchor_json)),job_id TEXT,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(owner,note_id)) STRICT, WITHOUT ROWID",
	"CREATE INDEX IF NOT EXISTS review_notes_artifact ON review_notes(owner,source,digest)",
	"CREATE TABLE IF NOT EXISTS review_jobs(job_id TEXT PRIMARY KEY,owner TEXT NOT NULL,source TEXT NOT NULL,base_digest TEXT NOT NULL,name TEXT NOT NULL,title TEXT NOT NULL,terms_digest TEXT NOT NULL,changes_json TEXT NOT NULL CHECK(json_valid(changes_json)),mission_id TEXT UNIQUE,sent_ms INTEGER NOT NULL,verdict TEXT CHECK(verdict IN ('accepted','revised','set_aside')),verdict_ms INTEGER) STRICT",
	"CREATE INDEX IF NOT EXISTS review_jobs_owner ON review_jobs(owner,source,sent_ms)",
];
export const HOME_REVIEW_DDL: readonly string[] = [
	DECISION_CARDS_DDL,
	"CREATE INDEX IF NOT EXISTS decisions_open ON decisions(created_at,id) WHERE state='open' AND authority='owner'",
	...REVIEW_TABLES,
	...AGENT_TABLES,
	...SHARED_REVIEW_TABLES,
];

export const REVIEW_TABLE_NAMES = [
	"decision_cards",
	"review_notes",
	"review_jobs",
	...AGENT_TABLE_NAMES,
	...SHARED_REVIEW_TABLE_NAMES,
] as const;
