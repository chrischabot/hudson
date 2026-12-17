import type { SqliteReadSyncTx } from "@hudson/store/sqlite";

const PILE = 200;
const PACE_MS = 1_000;
const looked = new Map<string, number>();

// invariant(mission-control-journeys): reading the whole pile for every message makes a torrent slower with each one that waits. A large pile is looked at once a second, and an emergency at once.
export function wakesWorthReading(tx: SqliteReadSyncTx, targetId: string, now: number): boolean {
	const held = tx.all<{ kind: string }>(
		"SELECT kind FROM wake_items WHERE target_id=? AND state='held' ORDER BY seq DESC LIMIT ?",
		targetId,
		PILE,
	);
	if (held.length < PILE) return held.length > 0;
	const since = now - (looked.get(targetId) ?? 0);
	if (since >= 0 && since < PACE_MS && held[0]?.kind !== "emergency") return false;
	looked.set(targetId, now);
	return true;
}
