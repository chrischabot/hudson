import { ThreadId } from "@hudson/protocol/ids";
import type { ThreadReadTx } from "@hudson/store/journal";
import * as Schema from "effect/Schema";
export function investigatorAssignment(
	tx: ThreadReadTx,
	conversation: number,
	cutoff: number,
	task: number,
) {
	const row = tx.get<{
		entry: number;
		work: string | null;
		source: string;
		pass: string;
		cursor: number;
	}>(
		"SELECT placed_entry_id AS entry,json_extract(payload_json,'$.data.work') AS work,json_extract(payload_json,'$.data.pass') AS pass,json_extract(payload_json,'$.data.cursor') AS cursor,json_extract(payload_json,'$.data.source') AS source FROM thread_submissions WHERE conversation_id=? AND placed_entry_id<=? AND status='placed' AND kind='wake' AND json_extract(payload_json,'$.sender.kind')='service' AND json_extract(payload_json,'$.sender.id')='investigator' AND json_extract(payload_json,'$.data.kind')='investigation' ORDER BY id DESC LIMIT 1",
		conversation,
		cutoff,
	);
	return row && Schema.is(ThreadId)(row.source)
		? {
				entry: row.entry,
				assignment: { pass: row.pass, cursor: row.cursor },
				tasks: new Set([
					task,
					...tx
						.all<{ id: number }>(
							"SELECT id FROM thread_tasks WHERE owner_task_id=? AND conversation_id=?",
							task,
							conversation,
						)
						.map((r) => r.id),
				]),
				message:
					"Investigate authorized history for thread " +
					row.source +
					". Compare exact cited evidence via history_search/memory_read. Submit justified updates via memory_write with expectedRevision and source_spans; keep conflicting scoped facts. Stop quietly if none warranted. Work: " +
					(row.work ?? "[]"),
			}
		: undefined;
}
