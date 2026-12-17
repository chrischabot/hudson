import { StoreError } from "./errors.ts";
import type { SqliteSyncTx } from "./sqlite.ts";
export function migrateThreadExecutiveSchema(tx: SqliteSyncTx): void {
	const version = tx.get<{ version: number }>(
		"SELECT version FROM hudson_schema WHERE component='hudson.thread'",
	)?.version;
	if (version === 2) return;
	if (version !== 1)
		throw new StoreError({
			code: "schema_verification_failed",
			message: "Unsupported writer version for executive migration",
		});
	tx.exec(`CREATE TABLE thread_prefix_epochs (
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
CREATE TABLE thread_compaction_checkpoints (
  conversation_id INTEGER NOT NULL,
  prefix_epoch INTEGER NOT NULL,
  cut_entry_id INTEGER NOT NULL REFERENCES thread_entries(id),
  checkpoint_text TEXT NOT NULL,
  written_at_iso TEXT NOT NULL,
  memory_map_revision INTEGER NOT NULL CHECK(memory_map_revision >= 0),
  PRIMARY KEY(conversation_id,prefix_epoch),
  FOREIGN KEY(conversation_id,prefix_epoch)
    REFERENCES thread_prefix_epochs(conversation_id,prefix_epoch)
) STRICT;
`);
	tx.run("UPDATE hudson_schema SET version=2,min_reader_version=2 WHERE component='hudson.thread'");
}
