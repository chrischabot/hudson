import { AGENT_TABLE_NAMES, AGENT_TABLES } from "./agent-tables.ts";
import { DECISION_CARDS_DDL, DECISION_RELATIONS_DDL } from "./decision-cards.ts";
import { SHARED_REVIEW_TABLE_NAMES, SHARED_REVIEW_TABLES } from "./shared-reviews.ts";

export const REVIEW_TABLES: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS review_notes(owner TEXT NOT NULL,note_id TEXT NOT NULL,source TEXT NOT NULL,digest TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),state TEXT NOT NULL CHECK(state IN ('draft','staged','sent')),body TEXT NOT NULL,anchor_json TEXT CHECK(anchor_json IS NULL OR json_valid(anchor_json)),job_id TEXT,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(owner,note_id)) STRICT, WITHOUT ROWID",
	"CREATE INDEX IF NOT EXISTS review_notes_artifact ON review_notes(owner,source,digest)",
	"CREATE TABLE IF NOT EXISTS review_jobs(job_id TEXT PRIMARY KEY,owner TEXT NOT NULL,source TEXT NOT NULL,base_digest TEXT NOT NULL,name TEXT NOT NULL,title TEXT NOT NULL,terms_digest TEXT NOT NULL,changes_json TEXT NOT NULL CHECK(json_valid(changes_json)),mission_id TEXT UNIQUE,sent_ms INTEGER NOT NULL,verdict TEXT CHECK(verdict IN ('accepted','revised','set_aside')),verdict_ms INTEGER) STRICT",
	"CREATE INDEX IF NOT EXISTS review_jobs_owner ON review_jobs(owner,source,sent_ms)",
	"CREATE INDEX IF NOT EXISTS review_jobs_base_digest ON review_jobs(base_digest,verdict)",
];
export const HOME_REVIEW_DDL: readonly string[] = [
	DECISION_CARDS_DDL,
	...DECISION_RELATIONS_DDL,
	"CREATE INDEX IF NOT EXISTS decisions_open ON decisions(created_at,id) WHERE state='open' AND authority='owner'",
	"CREATE INDEX IF NOT EXISTS idx_executive_presence_expires ON executive_presence(expires_ms)",
	"CREATE INDEX IF NOT EXISTS idx_executive_offer_routes_thread ON executive_offer_routes(thread,generation,event_id)",
	"CREATE INDEX IF NOT EXISTS idx_barrier_members_child ON barrier_members(child_thread_id,barrier_id)",
	"CREATE INDEX IF NOT EXISTS idx_strategic_candidates_origin ON strategic_fact_candidates(scope,origin_key,claim_digest)",
	"CREATE INDEX IF NOT EXISTS idx_strategic_candidates_wake ON strategic_fact_candidates(scope,created_ms,id) WHERE disposition IN ('pending','forwarded')",
	"CREATE INDEX IF NOT EXISTS idx_mission_outbox_mission_kind ON mission_outbox(mission_id,kind,state)",
	"CREATE INDEX IF NOT EXISTS idx_mission_artifacts_digest ON mission_artifacts(digest)",
	...REVIEW_TABLES,
	...AGENT_TABLES,
	...SHARED_REVIEW_TABLES,
];

export const REVIEW_TABLE_NAMES = [
	"decision_cards",
	"decision_relations",
	"review_notes",
	"review_jobs",
	...AGENT_TABLE_NAMES,
	...SHARED_REVIEW_TABLE_NAMES,
] as const;
