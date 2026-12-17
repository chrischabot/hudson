import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import { standingOf } from "./decision-effects.ts";
import { roomIdle } from "./frontstage.ts";
import { candidateWakes } from "./strategic-candidates.ts";

// invariant(mission-control-16): questions that waited for an approved action are looked at again when the outside service has said what happened. The manager hears that once, never when the owner merely said yes.
function outcomeWakes(tx: SqliteReadSyncTx, scope: string, host: string, now: number) {
	const waiting = tx.all<{ first: string; id: string; question: string }>(
		"SELECT DISTINCT json_extract(r.value,'$.decision') AS first,d.id,d.question FROM decision_cards c JOIN decisions d ON d.id=c.decision_id,json_each(c.body_json,'$.related') r JOIN decisions f ON f.id=json_extract(r.value,'$.decision') WHERE d.state='open' AND d.authority='owner' AND json_extract(r.value,'$.first')=1 AND f.effect_approval IS NOT NULL ORDER BY d.created_at,d.id LIMIT 64",
	);
	if (waiting.length === 0) return [];
	const seat = tx.get<{ thread: string; generation: number; epoch: number }>(
		`SELECT p.thread_id AS thread,p.generation,m.epoch FROM executive_principals p JOIN mission_placements m ON m.thread_id=p.thread_id WHERE p.scope=? AND p.active=1 AND p.role IN ('chief','manager') AND m.host_id=? AND ${roomIdle} LIMIT 1`,
		scope,
		host,
		now,
		now,
	);
	if (!seat) return [];
	return [...new Set(waiting.map(({ first }) => first))].flatMap((first) => {
		const standing = standingOf(tx, scope, first);
		const batch = `outcome-${first}-${standing?.answer ?? ""}`;
		if (
			standing?.state !== "settled" ||
			tx.get(
				"SELECT 1 FROM executive_offer_deliveries WHERE batch=? AND thread=? AND generation=?",
				batch,
				seat.thread,
				seat.generation,
			)
		)
			return [];
		const asks = waiting.filter((entry) => entry.first === first);
		return [
			{
				...seat,
				batch,
				class: "editorial",
				body: canonicalJson({
					task: "These questions waited for this. Correct each one for what happened, or withdraw it with the reason.",
					about: standing.question,
					outcome: standing.answer,
					waiting: asks.map(({ id, question }) => ({ decisionId: id, question })),
				}),
			},
		];
	});
}

export const managerWakes = (tx: SqliteReadSyncTx, scope: string, host: string, now: number) => [
	...candidateWakes(tx, scope, host, now),
	...outcomeWakes(tx, scope, host, now),
];
