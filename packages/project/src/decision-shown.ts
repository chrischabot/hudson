import type { DecisionCard } from "@hudson/protocol/decision-card";
import { DisplayedDecision } from "@hudson/protocol/decisions-executive";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decisionCardOf } from "./decision-cards.ts";
import { type DecisionFacts, decisionFacts } from "./decision-sources.ts";

interface AskRow {
	readonly id: string;
	readonly version: number;
	readonly question: string;
	readonly options_json: string;
	readonly effect_approval: string | null;
}

export interface ShownDecision {
	readonly card: DisplayedDecision | null;
	readonly support: DecisionCard | null;
	readonly facts: DecisionFacts;
}

const decodeDisplayed = Schema.decodeUnknownOption(DisplayedDecision);

export function shownDecision(
	tx: SqliteReadSyncTx,
	scope: string,
	row: AskRow,
	now: number,
): ShownDecision {
	const support = decisionCardOf(tx, row.id);
	const facts = decisionFacts(tx, scope, row.id, support, now);
	const card = decodeDisplayed({
		id: row.id,
		version: row.version,
		question: row.question,
		options: JSON.parse(row.options_json),
		approval: row.effect_approval ? JSON.parse(row.effect_approval) : null,
		...(facts.basis ? { basis: facts.basis } : {}),
	});
	return { card: Option.getOrNull(card), support, facts };
}
