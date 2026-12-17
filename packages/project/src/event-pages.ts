import type { SqliteReadSyncTx } from "@hudson/store/sqlite";

const PAGE = 50;

interface Payload {
	readonly id?: unknown;
	readonly facts?: { readonly typed: unknown; readonly entity?: string };
}

export function groupEvents(
	tx: SqliteReadSyncTx,
	groupId: string,
	{ cursor, limit = PAGE }: { readonly cursor?: string; readonly limit?: number },
) {
	const size = Math.min(100, limit);
	const rows = tx.all<{
		seq: number;
		event_id: string;
		subject: string;
		received_at: number;
		payload_json: string;
	}>(
		"SELECT seq,event_id,subject,received_at,payload_json FROM ingested_events WHERE group_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
		groupId,
		Number(cursor ?? Number.MAX_SAFE_INTEGER),
		size + 1,
	);
	const shown = rows.slice(0, size);
	return {
		events: shown.map((row) => {
			const { facts, id } = JSON.parse(row.payload_json) as Payload;
			return {
				eventId: typeof id === "string" ? id.split("/")[0] : row.event_id,
				groupId,
				title: row.subject,
				occurredAt: row.received_at,
				receivedAt: row.received_at,
				...(facts ? { typed: facts.typed } : {}),
				...(facts?.entity ? { entity: facts.entity } : {}),
			};
		}),
		...(rows.length > size ? { nextCursor: String(shown.at(-1)?.seq) } : {}),
	};
}
