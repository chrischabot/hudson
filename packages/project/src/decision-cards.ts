import { canonicalJson } from "@hudson/protocol/canonical";
import { DecisionCard } from "@hudson/protocol/decision-card";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";

export const DECISION_CARDS_DDL =
	"CREATE TABLE IF NOT EXISTS decision_cards(decision_id TEXT PRIMARY KEY,body_json TEXT NOT NULL) STRICT";

export const DECISION_RELATIONS_DDL: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS decision_relations(from_decision_id TEXT NOT NULL,to_decision_id TEXT NOT NULL,first INTEGER NOT NULL DEFAULT 0 CHECK(first IN (0,1)),reason TEXT NOT NULL DEFAULT '',from_created_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(from_decision_id,to_decision_id)) STRICT, WITHOUT ROWID",
	"CREATE INDEX IF NOT EXISTS idx_decision_relations_to ON decision_relations(to_decision_id,from_created_at,from_decision_id)",
	"CREATE INDEX IF NOT EXISTS idx_decision_relations_first ON decision_relations(first,from_created_at,from_decision_id,to_decision_id) WHERE first=1",
	"INSERT OR IGNORE INTO decision_relations(from_decision_id,to_decision_id,first,reason,from_created_at) SELECT c.decision_id,json_extract(r.value,'$.decision'),CASE WHEN json_extract(r.value,'$.first')=1 THEN 1 ELSE 0 END,coalesce(json_extract(r.value,'$.reason'),''),coalesce((SELECT d.created_at FROM decisions d WHERE d.id=c.decision_id),0) FROM decision_cards c,json_each(c.body_json,'$.related') r WHERE json_type(c.body_json,'$.related')='array' AND typeof(json_extract(r.value,'$.decision'))='text'",
];

const decodeCard = Schema.decodeUnknownOption(DecisionCard);
const stored = (tx: SqliteReadSyncTx, decisionId: string) =>
	tx.get<{ body_json: string }>(
		"SELECT body_json FROM decision_cards WHERE decision_id=?",
		decisionId,
	)?.body_json;

export const decisionCardOf = (tx: SqliteReadSyncTx, decisionId: string): DecisionCard | null => {
	const body = stored(tx, decisionId);
	return body === undefined ? null : Option.getOrNull(decodeCard(JSON.parse(body)));
};

function syncDecisionRelations(tx: SqliteSyncTx, decisionId: string, cardJson: string): void {
	tx.run("DELETE FROM decision_relations WHERE from_decision_id=?", decisionId);
	const parsed = decodeCard(JSON.parse(cardJson));
	if (Option.isNone(parsed) || !parsed.value.related?.length) return;
	const createdAt =
		tx.get<{ created_at: number }>("SELECT created_at FROM decisions WHERE id=?", decisionId)
			?.created_at ?? 0;
	for (const link of parsed.value.related) {
		tx.run(
			"INSERT OR REPLACE INTO decision_relations(from_decision_id,to_decision_id,first,reason,from_created_at) VALUES(?,?,?,?,?)",
			decisionId,
			link.decision,
			link.first ? 1 : 0,
			link.reason,
			createdAt,
		);
	}
}

export function deleteDecisionCard(tx: SqliteSyncTx, decisionId: string): void {
	tx.run("DELETE FROM decision_cards WHERE decision_id=?", decisionId);
	tx.run("DELETE FROM decision_relations WHERE from_decision_id=?", decisionId);
}

const askCard = ({ card, context, gaps, title }: Readonly<Record<string, unknown>>) =>
	card ??
	(title === undefined && context === undefined && gaps === undefined
		? undefined
		: {
				...(title === undefined ? {} : { title }),
				...(context === undefined ? {} : { context }),
				...(Array.isArray(gaps)
					? { evidence: gaps.map((label) => ({ label, outcome: "missing" })) }
					: {}),
			});

export function readCard(ask: Readonly<Record<string, unknown>>): string | undefined {
	const value = askCard(ask);
	if (value === undefined) return undefined;
	const card = decodeCard(value);
	if (Option.isNone(card))
		throw new RefusalSignal("invalid_decision", {
			detail:
				"Keep it short: a title up to 80 characters, up to 6 context paragraphs, up to 12 gaps and sources, and one result per option up to 300 characters.",
		});
	const body = canonicalJson(card.value);
	return body === "{}" ? undefined : body;
}

// invariant(mission-control-05): new supporting facts on an open ask are a new version of it, so an answer given to the old facts is refused instead of applied.
export function keepCard(
	tx: SqliteSyncTx,
	decisionId: string,
	card: string | undefined,
	folded: boolean,
	nowMs: number,
): boolean {
	if (card === undefined || stored(tx, decisionId) === card) return false;
	tx.run(
		"INSERT INTO decision_cards(decision_id,body_json) VALUES(?,?) ON CONFLICT(decision_id) DO UPDATE SET body_json=excluded.body_json",
		decisionId,
		card,
	);
	syncDecisionRelations(tx, decisionId, card);
	if (!folded) return false;
	tx.run(
		"UPDATE decisions SET version=version+1,updated_at=? WHERE id=? AND state='open'",
		nowMs,
		decisionId,
	);
	return true;
}
