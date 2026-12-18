import type { SqliteConnection } from "@hudson/store/sqlite";

const OWN_WORK = [
	"document_drafts",
	"document_steps",
	"document_passages",
	"review_notes",
	"review_jobs",
] as const;

// invariant(mission-control-28): a person is known by the key of the computer they sit at, so what they wrote for themselves is handed to their name on the new computer when the project arrives there. Work already kept under that name stays.
export const bringOwnWork = (conn: SqliteConnection, from: string, to: string) =>
	conn.writeImmediate((tx) => {
		for (const table of OWN_WORK)
			tx.run(`UPDATE OR IGNORE ${table} SET owner=? WHERE owner=?`, to, from);
	});
