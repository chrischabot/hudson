import type { InboxWatch } from "@hudson/protocol/ssp/inbox";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { kvPrefixBounds } from "../store.ts";

export interface Mark {
	readonly seen: number;
	readonly snoozedUntil: number | null;
	readonly snoozedRevision: number | null;
	readonly snoozedDeadline: number | null;
	readonly dismissed: number | null;
}

export const UNMARKED: Mark = {
	seen: -1,
	snoozedUntil: null,
	snoozedRevision: null,
	snoozedDeadline: null,
	dismissed: null,
};

const LEGACY_SNOOZE = "needs_you_snooze:";

interface MarkRow {
	readonly item_id: string;
	readonly seen_revision: number;
	readonly snoozed_until: number | null;
	readonly snoozed_revision: number | null;
	readonly snoozed_deadline: number | null;
	readonly dismissed_revision: number | null;
}

export function readMarks(tx: SqliteReadSyncTx, viewer: string): ReadonlyMap<string, Mark> {
	const marks = new Map<string, Mark>();
	for (const row of tx.all<{ value_json: string }>(
		"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
		...kvPrefixBounds(LEGACY_SNOOZE),
	)) {
		const value = JSON.parse(row.value_json) as { itemId?: unknown; until?: unknown };
		if (typeof value.itemId === "string" && typeof value.until === "number")
			marks.set(value.itemId, { ...UNMARKED, snoozedUntil: value.until });
	}
	for (const row of tx.all<MarkRow>(
		"SELECT item_id,seen_revision,snoozed_until,snoozed_revision,snoozed_deadline,dismissed_revision FROM inbox_marks WHERE viewer=?",
		viewer,
	))
		marks.set(row.item_id, {
			seen: row.seen_revision,
			snoozedUntil: row.snoozed_until,
			snoozedRevision: row.snoozed_revision,
			snoozedDeadline: row.snoozed_deadline,
			dismissed: row.dismissed_revision,
		});
	return marks;
}

export type MarkChange =
	| { readonly kind: "seen"; readonly revision: number }
	| {
			readonly kind: "snooze";
			readonly revision: number;
			readonly until: number;
			readonly deadlineAt: number | null;
	  }
	| { readonly kind: "wake" }
	| { readonly kind: "dismiss"; readonly revision: number }
	| { readonly kind: "restore" };

// invariant(mission-control-05): a seen mark only moves forward through the revision that was shown, so an older device can never clear a newer change.
export function writeMark(
	tx: SqliteSyncTx,
	viewer: string,
	itemId: string,
	legacyId: string | null,
	change: MarkChange,
	now: number,
): Mark {
	const legacy =
		legacyId === null
			? undefined
			: tx.get<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key=?",
					LEGACY_SNOOZE + legacyId,
				);
	const carried = legacy
		? ((JSON.parse(legacy.value_json) as { until?: unknown }).until as number | undefined)
		: undefined;
	tx.run(
		"INSERT INTO inbox_marks(viewer,item_id,snoozed_until,updated_ms) VALUES(?,?,?,?) ON CONFLICT(viewer,item_id) DO NOTHING",
		viewer,
		itemId,
		typeof carried === "number" ? carried : null,
		now,
	);
	if (legacyId !== null && (change.kind === "snooze" || change.kind === "wake"))
		tx.run("DELETE FROM kv WHERE key=?", LEGACY_SNOOZE + legacyId);
	if (change.kind === "seen")
		tx.run(
			"UPDATE inbox_marks SET seen_revision=max(seen_revision,?),updated_ms=? WHERE viewer=? AND item_id=?",
			change.revision,
			now,
			viewer,
			itemId,
		);
	else if (change.kind === "snooze")
		tx.run(
			"UPDATE inbox_marks SET snoozed_until=?,snoozed_revision=?,snoozed_deadline=?,seen_revision=max(seen_revision,?),updated_ms=? WHERE viewer=? AND item_id=?",
			change.until,
			change.revision,
			change.deadlineAt,
			change.revision,
			now,
			viewer,
			itemId,
		);
	else if (change.kind === "wake")
		tx.run(
			"UPDATE inbox_marks SET snoozed_until=NULL,snoozed_revision=NULL,snoozed_deadline=NULL,updated_ms=? WHERE viewer=? AND item_id=?",
			now,
			viewer,
			itemId,
		);
	else
		tx.run(
			"UPDATE inbox_marks SET dismissed_revision=?,updated_ms=? WHERE viewer=? AND item_id=?",
			change.kind === "dismiss" ? change.revision : null,
			now,
			viewer,
			itemId,
		);
	return readMarks(tx, viewer).get(itemId) ?? UNMARKED;
}

// invariant(mission-control-03): a snooze covers only the terms it was set on; a changed request or an earlier cutoff before the return time brings the request back at once.
export function snoozeHolds(
	mark: Mark,
	item: { readonly revision: number; readonly deadlineAt: number | null },
	now: number,
): boolean {
	if (mark.snoozedUntil === null || mark.snoozedUntil <= now) return false;
	if (mark.snoozedRevision === null) return true;
	if (mark.snoozedRevision !== item.revision) return false;
	return !(
		item.deadlineAt !== null &&
		item.deadlineAt < mark.snoozedUntil &&
		item.deadlineAt !== mark.snoozedDeadline
	);
}

interface WatchRow {
	readonly watch_id: string;
	readonly revision: number;
	readonly item_id: string;
	readonly subject: string;
	readonly condition: InboxWatch["condition"];
	readonly words: string;
	readonly state: InboxWatch["state"];
	readonly from_revision: number;
	readonly created_ms: number;
	readonly matched_ms: number | null;
	readonly match_json: string | null;
}

interface WatchMatch {
	readonly consequence: string;
	readonly occurredAt: number | null;
	readonly source: string;
	readonly threadId: string | null;
	readonly scope: string | null;
	readonly projectName: string | null;
}

export interface StoredWatch extends InboxWatch {
	readonly match: WatchMatch | null;
}

const watchOf = (row: WatchRow): StoredWatch => ({
	watchId: row.watch_id,
	revision: row.revision,
	itemId: row.item_id,
	subject: row.subject,
	condition: row.condition,
	words: row.words,
	state: row.state,
	fromRevision: row.from_revision,
	createdAt: row.created_ms,
	matchedAt: row.matched_ms,
	match: row.match_json ? (JSON.parse(row.match_json) as WatchMatch) : null,
});

export const publicWatch = ({ match: _match, ...watch }: StoredWatch): InboxWatch => watch;

export const readWatches = (tx: SqliteReadSyncTx, viewer: string): readonly StoredWatch[] =>
	tx
		.all<WatchRow>(
			"SELECT * FROM inbox_watches WHERE viewer=? AND state<>'ended' ORDER BY created_ms DESC,watch_id LIMIT 500",
			viewer,
		)
		.map(watchOf);

const getWatch = (tx: SqliteReadSyncTx, viewer: string, watchId: string) => {
	const row = tx.get<WatchRow>(
		"SELECT * FROM inbox_watches WHERE viewer=? AND watch_id=?",
		viewer,
		watchId,
	);
	return row ? watchOf(row) : undefined;
};

export function createWatch(
	tx: SqliteSyncTx,
	viewer: string,
	input: Pick<
		InboxWatch,
		"watchId" | "itemId" | "subject" | "condition" | "words" | "fromRevision"
	>,
	now: number,
): StoredWatch | undefined {
	tx.run(
		"INSERT INTO inbox_watches(watch_id,viewer,item_id,subject,condition,words,state,from_revision,created_ms,updated_ms) VALUES(?,?,?,?,?,?,'watching',?,?,?) ON CONFLICT(watch_id) DO NOTHING",
		input.watchId,
		viewer,
		input.itemId,
		input.subject,
		input.condition,
		input.words,
		input.fromRevision,
		now,
		now,
	);
	return getWatch(tx, viewer, input.watchId);
}

export function changeWatch(
	tx: SqliteSyncTx,
	viewer: string,
	input: {
		readonly watchId: string;
		readonly expectedRevision: number;
		readonly end: boolean;
		readonly condition?: InboxWatch["condition"];
		readonly words?: string;
		readonly fromRevision?: number;
	},
	now: number,
): StoredWatch | "missing" | "stale" {
	const current = getWatch(tx, viewer, input.watchId);
	if (!current || current.state === "ended") return "missing";
	if (current.revision !== input.expectedRevision) return "stale";
	if (input.end)
		tx.run(
			"UPDATE inbox_watches SET state=CASE state WHEN 'watching' THEN 'ended' ELSE state END,revision=revision+1,updated_ms=? WHERE watch_id=?",
			now,
			input.watchId,
		);
	else
		tx.run(
			"UPDATE inbox_watches SET condition=?,words=?,from_revision=?,revision=revision+1,updated_ms=? WHERE watch_id=? AND state='watching'",
			input.condition ?? current.condition,
			input.words ?? current.words,
			input.fromRevision ?? current.fromRevision,
			now,
			input.watchId,
		);
	return getWatch(tx, viewer, input.watchId) ?? "missing";
}

export function settleWatch(
	tx: SqliteSyncTx,
	watch: StoredWatch,
	match: WatchMatch,
	now: number,
): void {
	tx.run(
		"UPDATE inbox_watches SET state='matched',matched_ms=?,match_json=?,updated_ms=? WHERE watch_id=? AND state='watching' AND revision=?",
		now,
		JSON.stringify(match),
		now,
		watch.watchId,
		watch.revision,
	);
}

export const advanceRead = (
	tx: SqliteSyncTx,
	viewer: string,
	source: string,
	through: number,
	now: number,
): number => {
	tx.run(
		"INSERT INTO inbox_reads(viewer,source_id,read_through,updated_ms) VALUES(?,?,?,?) ON CONFLICT(viewer,source_id) DO UPDATE SET read_through=max(read_through,excluded.read_through),updated_ms=excluded.updated_ms",
		viewer,
		source,
		Math.min(through, now),
		now,
	);
	return readThrough(tx, viewer).get(source) ?? through;
};

export const readThrough = (tx: SqliteReadSyncTx, viewer: string): ReadonlyMap<string, number> =>
	new Map(
		tx
			.all<{ source_id: string; read_through: number }>(
				"SELECT source_id,read_through FROM inbox_reads WHERE viewer=?",
				viewer,
			)
			.map((row) => [row.source_id, row.read_through]),
	);
