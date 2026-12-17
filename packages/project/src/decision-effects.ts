import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";

export interface ApprovedEffect {
	readonly state: "waiting" | "checking" | "done" | "failed";
	readonly detail: string;
}

const STATES: Readonly<Record<string, ApprovedEffect["state"]>> = {
	held: "waiting",
	unknown: "checking",
	committed: "done",
	failed: "failed",
	denied: "failed",
};
const reasonIn = (json: string | null): string => {
	const { reason } = JSON.parse(json ?? "{}") as { readonly reason?: unknown };
	return typeof reason === "string" ? reason.slice(0, 600) : "";
};

export interface RequestedEffect {
	readonly key: string;
	readonly action: string;
}

export const requestedEffect = (approval: string | null): RequestedEffect | null => {
	if (approval === null) return null;
	const { terms } = JSON.parse(approval) as {
		readonly terms: { readonly effectKey: string; readonly action: unknown };
	};
	return { key: terms.effectKey, action: canonicalJson(terms.action) };
};

// invariant(mission-control-05): saying yes is not the same as it having happened. After an approval the owner sees whether the outside service confirmed it, refused it or has not answered, and a missing answer never counts as either.
export function approvedEffect(
	tx: SqliteReadSyncTx,
	scope: string,
	decision: {
		readonly state: string;
		readonly answered_option: string | null;
		readonly effect_approval: string | null;
	},
): ApprovedEffect | null {
	if (decision.effect_approval === null || decision.state !== "answered") return null;
	const { option, terms } = JSON.parse(decision.effect_approval) as {
		readonly option: string;
		readonly terms: { readonly effectKey: string };
	};
	if (decision.answered_option !== option) return null;
	const row = tx.get<{ state: string; result: string | null }>(
		"SELECT state,result FROM executive_effects WHERE scope=? AND effect_key=?",
		scope,
		terms.effectKey,
	);
	const state = STATES[row?.state ?? "held"] ?? "checking";
	return { state, detail: state === "failed" ? reasonIn(row?.result ?? null) : "" };
}

interface Asked {
	readonly id: string;
	readonly question: string;
	readonly state: string;
	readonly answered_option: string | null;
	readonly effect_approval: string | null;
}

// invariant(mission-control-16): an approval can be issued again under another id while it stays one request, so whatever waits for it follows the action and not the id.
const currentAsk = (tx: SqliteReadSyncTx, id: string): Asked | undefined =>
	tx.get<Asked>(
		"SELECT d.id,d.question,d.state,d.answered_option,d.effect_approval FROM decisions d,decisions named WHERE named.id=? AND named.authority='owner' AND (d.id=named.id OR json_extract(d.effect_approval,'$.terms.effectKey')=json_extract(named.effect_approval,'$.terms.effectKey')) ORDER BY d.created_at DESC,d.rowid DESC LIMIT 1",
		id,
	);

interface Standing {
	readonly question: string;
	readonly state: "open" | "confirming" | "settled";
	readonly answer: string | null;
}

export function standingOf(tx: SqliteReadSyncTx, scope: string, id: string): Standing | undefined {
	const ask = currentAsk(tx, id);
	if (!ask) return undefined;
	const { answered_option: answer, question } = ask;
	if (ask.state === "open") return { question, state: "open", answer: null };
	const effect = approvedEffect(tx, scope, ask);
	if (effect?.state === "waiting" || effect?.state === "checking")
		return { question, state: "confirming", answer };
	return {
		question,
		state: "settled",
		answer: effect?.state === "failed" ? "It didn’t happen" : effect ? "It happened" : answer,
	};
}
