import { REVIEW_TABLES } from "@hudson/project/review-tables";

export const inboxTables: readonly string[] = [
	...REVIEW_TABLES,
	`CREATE TABLE IF NOT EXISTS inbox_marks(viewer TEXT NOT NULL,item_id TEXT NOT NULL,seen_revision INTEGER NOT NULL DEFAULT -1,snoozed_until INTEGER,snoozed_revision INTEGER,snoozed_deadline INTEGER,dismissed_revision INTEGER,updated_ms INTEGER NOT NULL,PRIMARY KEY(viewer,item_id)) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inbox_watches(watch_id TEXT PRIMARY KEY,viewer TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,item_id TEXT NOT NULL,subject TEXT NOT NULL,condition TEXT NOT NULL CHECK(condition IN ('finishes','fails','changes')),words TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('watching','matched','ended')),from_revision INTEGER NOT NULL,created_ms INTEGER NOT NULL,matched_ms INTEGER,match_json TEXT CHECK(match_json IS NULL OR json_valid(match_json)),updated_ms INTEGER NOT NULL) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS inbox_watches_open ON inbox_watches(viewer,item_id) WHERE state='watching'`,
	`CREATE TABLE IF NOT EXISTS inbox_reads(viewer TEXT NOT NULL,source_id TEXT NOT NULL,read_through INTEGER NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(viewer,source_id)) STRICT, WITHOUT ROWID`,
];
