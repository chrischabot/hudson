import type { SourceSpan } from "@hudson/protocol/executive";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
export function hasForgottenSpan(tx: SqliteReadSyncTx, s: typeof SourceSpan.Type) {
	return !!tx.get(
		"SELECT 1 FROM mem_source_tombstones WHERE source_home=? AND thread_id=? AND entry_id=? AND start_byte<? AND end_byte>? LIMIT 1",
		s.sourceHome,
		s.threadId,
		s.entryId,
		s.end,
		s.start,
	);
}
export const forgottenSpans = (spans: string) =>
	`EXISTS(SELECT 1 FROM json_each(${spans}) s JOIN mem_source_tombstones t ON t.source_home=json_extract(s.value,'$.sourceHome') AND t.thread_id=json_extract(s.value,'$.threadId') AND t.entry_id=json_extract(s.value,'$.entryId') AND t.start_byte<json_extract(s.value,'$.end') AND t.end_byte>json_extract(s.value,'$.start'))`;
