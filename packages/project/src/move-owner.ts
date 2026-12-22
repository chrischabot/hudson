import type { HostPrincipalId, OwnerPrincipalId } from "@hudson/protocol/ids";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";

const SAFE_TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function discoverOwnerScopedTables(tx: SqliteReadSyncTx): readonly string[] {
	const tables = tx
		.all<{ readonly name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
		)
		.map((row) => row.name)
		.filter((name) => SAFE_TABLE_NAME.test(name));
	const owned: string[] = [];
	for (const table of tables) {
		const cols = tx.all<{ readonly name: string }>(`PRAGMA table_info("${table}")`);
		if (cols.some((col) => col.name === "owner")) owned.push(table);
	}
	return owned;
}

// invariant(mission-control-28): owner-scoped work (drafts, steps, passages, reviews, sittings, and future owner tables) is discovered from sqlite_master rather than a hand-maintained list so host-to-owner principal rewrites never strand a table on move.
export const bringOwnWork = (
	conn: SqliteConnection,
	from: HostPrincipalId | OwnerPrincipalId | string,
	to: OwnerPrincipalId | HostPrincipalId | string,
) =>
	conn.writeImmediate((tx) => {
		for (const table of discoverOwnerScopedTables(tx)) {
			tx.run(`UPDATE OR IGNORE "${table}" SET owner = ? WHERE owner = ?`, to, from);
		}
	});
