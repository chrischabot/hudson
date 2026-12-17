export const executiveMemoryDdl = [
	`ALTER TABLE mem_entry ADD COLUMN audience TEXT NOT NULL DEFAULT '["owner"]'
  CHECK(json_type(audience)='array' AND json_array_length(audience)>0)`,
	`ALTER TABLE mem_entry ADD COLUMN source_spans TEXT NOT NULL DEFAULT '[]'
  CHECK(json_type(source_spans)='array')`,
	`CREATE TABLE strategic_fact_candidates (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, origin_key TEXT NOT NULL,
  claim_digest TEXT NOT NULL, quote TEXT NOT NULL, source_spans TEXT NOT NULL
    CHECK(json_type(source_spans)='array' AND json_array_length(source_spans)>0),
  audience TEXT NOT NULL CHECK(json_type(audience)='array' AND json_array_length(audience)>0),
  disposition TEXT NOT NULL CHECK(disposition IN ('pending','discarded','forwarded','saved','forgotten')),
  entry_id TEXT REFERENCES mem_entry(id), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  UNIQUE(scope,origin_key), CHECK(disposition!='saved' OR entry_id IS NOT NULL)
) STRICT`,
	`CREATE INDEX strategic_candidates_inbox ON strategic_fact_candidates(scope,disposition,created_ms)`,
	`CREATE TABLE mem_source_tombstones (
  source_home TEXT NOT NULL, thread_id TEXT NOT NULL, entry_id INTEGER NOT NULL CHECK(entry_id>0),
  entry_digest TEXT NOT NULL, start_byte INTEGER NOT NULL CHECK(start_byte>=0),
  end_byte INTEGER NOT NULL CHECK(end_byte>start_byte),
  forget_key TEXT NOT NULL, forgotten_ms INTEGER NOT NULL,
  PRIMARY KEY(source_home,thread_id,entry_id,entry_digest,start_byte,end_byte)
) STRICT`,
	`CREATE TABLE mem_revision_sources (
  entry_id TEXT NOT NULL REFERENCES mem_entry(id), revision INTEGER NOT NULL CHECK(revision>0),
  audience TEXT NOT NULL CHECK(json_type(audience)='array'),
  source_spans TEXT NOT NULL CHECK(json_type(source_spans)='array'),
  PRIMARY KEY(entry_id,revision)
) STRICT`,
	`INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans)
  SELECT id,revision,audience,source_spans FROM mem_entry`,
	`CREATE TABLE dream_reads(scope TEXT NOT NULL,thread_id TEXT NOT NULL,span TEXT NOT NULL CHECK(json_valid(span)),audience TEXT NOT NULL CHECK(json_type(audience)='array'),PRIMARY KEY(scope,thread_id,span,audience)) STRICT`,
	`CREATE TABLE mirror_redactions(scope TEXT NOT NULL,mirror_root TEXT NOT NULL,rel_path TEXT NOT NULL,disk_digest TEXT NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(scope,mirror_root,rel_path)) STRICT`,
];

export const readableMemoryAudience = `(?='owner' OR EXISTS(SELECT 1 FROM mem_revision_sources proven,json_each(proven.audience) a WHERE proven.entry_id=e.id AND proven.revision=e.revision AND json_array_length(proven.source_spans)>0 AND a.value IN ('*',?)))`;
