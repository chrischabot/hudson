import { canonicalJson } from "@hudson/protocol/canonical";
import { DecisionCard } from "@hudson/protocol/decision-card";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";

export const DECISION_CARDS_DDL =
	"CREATE TABLE IF NOT EXISTS decision_cards(decision_id TEXT PRIMARY KEY,body_json TEXT NOT NULL) STRICT";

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
	if (!folded) return false;
	tx.run(
		"UPDATE decisions SET version=version+1,updated_at=? WHERE id=? AND state='open'",
		nowMs,
		decisionId,
	);
	return true;
}
