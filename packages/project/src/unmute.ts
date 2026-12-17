import { matchesEventRule } from "@hudson/events/rules";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import {
	activeEventRules,
	eventHomeOp,
	placeWithRules,
	type RoomEventFacts,
	ruleSubject,
} from "./event-rules.ts";

const KEPT = 1_000;

interface Quiet {
	readonly seq: number;
	readonly event_id: string;
	readonly target_id: string;
	readonly source_id: string;
	readonly group_id: string;
	readonly payload_json: string;
}
interface Offered {
	readonly source: string;
	readonly group: string;
	readonly severity: 1 | 2 | 3 | 4 | 5;
	readonly facts?: RoomEventFacts;
}

// invariant(mission-control-14): taking back a mute also brings back what it held. Every message it kept quiet reaches the manager once, unless another rule still silences it.
export function removeEventRule(
	tx: SqliteSyncTx,
	scope: string,
	args: Record<string, unknown>,
	now: number,
) {
	const rule = activeEventRules(tx, now).find(({ ruleId }) => ruleId === args.ruleId);
	const removed = eventHomeOp(tx, scope, "event_rule_remove", args, now);
	if (rule?.kind !== "mute") return removed;
	const quiet = tx.all<Quiet>(
		"SELECT e.seq,e.event_id,e.target_id,e.source_id,e.group_id,e.payload_json FROM ingested_events e WHERE e.received_at>=? AND NOT EXISTS(SELECT 1 FROM wake_items w WHERE w.seq=e.seq) ORDER BY e.seq DESC LIMIT ?",
		rule.createdAt,
		KEPT,
	);
	for (const event of quiet.reverse()) {
		const offer = JSON.parse(event.payload_json) as Offered;
		if (!matchesEventRule(rule.match, ruleSubject(offer.facts, offer))) continue;
		const placed = placeWithRules(tx, offer, now);
		if (placed.muted) continue;
		tx.run(
			"INSERT OR IGNORE INTO wake_items(seq,target_id,kind,urgency,state,batch_id,payload_json,created_at) VALUES(?,?,'event',?,'held',NULL,?,?)",
			event.seq,
			event.target_id,
			placed.urgency,
			canonicalJson({
				eventId: event.event_id,
				groupId: event.group_id,
				sourceId: event.source_id,
			}),
			now,
		);
		tx.run(
			"UPDATE ingested_events SET severity=?,urgency=? WHERE seq=?",
			placed.severity,
			placed.urgency,
			event.seq,
		);
		tx.run(
			"UPDATE event_groups SET unseen_count=unseen_count+1,state=CASE state WHEN 'resolved' THEN 'open' ELSE state END WHERE group_id=?",
			event.group_id,
		);
	}
	return removed;
}
