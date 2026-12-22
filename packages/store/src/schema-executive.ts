import { StoreError } from "./errors.ts";
import type { SqliteSyncTx } from "./sqlite.ts";

export function migrateThreadExecutiveSchema(tx: SqliteSyncTx): void {
	const row = tx.get<{ readonly version: number }>(
		"SELECT version FROM hudson_schema WHERE component='hudson.thread'",
	);
	const version = row?.version;
	if (version !== 1 && version !== 2) {
		throw new StoreError({
			code: "schema_verification_failed",
			message: "Unsupported writer version for executive migration",
		});
	}
	tx.exec(
		"CREATE TABLE IF NOT EXISTS thread_capabilities (name TEXT PRIMARY KEY, min_version INTEGER NOT NULL CHECK (min_version >= 1)) STRICT, WITHOUT ROWID;",
	);
	if (
		!tx.get<{ readonly ok: number }>(
			"SELECT 1 AS ok FROM pragma_table_info('thread_context') WHERE name = 'last_compacted_head_tokens'",
		)
	) {
		tx.exec(
			"ALTER TABLE thread_context ADD COLUMN last_compacted_head_tokens INTEGER NOT NULL DEFAULT 0",
		);
	}
	if (version === 2) return;
	tx.exec(`CREATE TABLE IF NOT EXISTS thread_prefix_epochs (
  conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id),
  prefix_epoch INTEGER NOT NULL CHECK(prefix_epoch > 0),
  host_id TEXT NOT NULL,
  placement_epoch INTEGER NOT NULL CHECK(placement_epoch >= 0),
  mount_digest TEXT NOT NULL,
  audience_digest TEXT NOT NULL,
  memory_map_revision INTEGER NOT NULL CHECK(memory_map_revision >= 0),
  forget_watermark INTEGER NOT NULL CHECK(forget_watermark >= 0),
  environment_bytes BLOB NOT NULL,
  tools_bytes BLOB NOT NULL,
  prefix_bytes BLOB NOT NULL,
  written_at_iso TEXT NOT NULL,
  PRIMARY KEY(conversation_id,prefix_epoch)
) STRICT;
CREATE TABLE IF NOT EXISTS thread_compaction_checkpoints (
  conversation_id INTEGER NOT NULL,
  prefix_epoch INTEGER NOT NULL,
  cut_entry_id INTEGER NOT NULL REFERENCES thread_entries(id),
  checkpoint_text TEXT NOT NULL,
  written_at_iso TEXT NOT NULL,
  memory_map_revision INTEGER NOT NULL CHECK(memory_map_revision >= 0),
  PRIMARY KEY(conversation_id,prefix_epoch),
  FOREIGN KEY(conversation_id,prefix_epoch)
    REFERENCES thread_prefix_epochs(conversation_id,prefix_epoch)
) STRICT;`);
	// invariant(P0-DR-04): keep min_reader_version = 1 on additive executive tables so N+1 -> N rollbacks remain readable unless a capability row gates a breaking change.
	tx.run("UPDATE hudson_schema SET version=2 WHERE component='hudson.thread'");
}
