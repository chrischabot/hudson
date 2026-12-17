import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { DisplayedDecision, distinctDecisionOptions } from "@hudson/protocol/decisions-executive";
import {
	DecisionApproval,
	type ExecutiveAction,
	executiveEffectDigest,
} from "@hudson/protocol/executive-effects";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { keepCard, readCard } from "./decision-cards.ts";
import { acceptInstruction } from "./instructions.ts";
import { RefusalSignal } from "./refusals.ts";

export interface DecisionRow {
	readonly id: string;
	readonly effect_approval: string | null;
	readonly fold_key: string;
	readonly asker_id: string;
	readonly authority: "owner" | "manager";
	readonly state: "open" | "answered" | "defaulted" | "withdrawn" | "escalated";
	readonly question: string;
	readonly options_json: string;
	readonly recommendation: string | null;
	readonly reversible_default: string | null;
	readonly default_at: number | null;
	readonly answered_option: string | null;
	readonly answered_by: string | null;
	readonly answered_at: number | null;
	readonly note: string | null;
	readonly consultation_round: number;
	readonly consultation_state: "none" | "open" | "closed";
	readonly version: number;
	readonly created_at: number;
	readonly updated_at: number;
}

type EffectTerms = (typeof DecisionApproval.Type)["terms"];
export const unsupportedEffect = (action: ExecutiveAction) =>
	action.op === "force_push" || (action.op === "delete_resource" && !action.connector);
export const termsDigest = (scope: string, terms: EffectTerms) =>
	executiveEffectDigest({
		scope,
		thread: terms.thread,
		generation: terms.generation,
		key: terms.effectKey,
		action: terms.action,
	});

export function getDecisionOrThrow(tx: SqliteSyncTx, decisionId: string): DecisionRow {
	const row = tx.get<DecisionRow>("SELECT * FROM decisions WHERE id = ?", decisionId);
	if (!row) {
		throw new RefusalSignal("unknown_decision", {
			detail: `Decision ${decisionId} does not exist.`,
		});
	}
	return row;
}

function decisionAtVersion(tx: SqliteSyncTx, decisionId: string, expectedVersion: number) {
	const dec = getDecisionOrThrow(tx, decisionId);
	if (dec.version !== expectedVersion)
		throw new RefusalSignal("stale_version", { current: { id: dec.id, version: dec.version } });
	return dec;
}

function openDecisionAtVersion(tx: SqliteSyncTx, decisionId: string, expectedVersion: number) {
	const dec = decisionAtVersion(tx, decisionId, expectedVersion);
	if (dec.state !== "open")
		throw new RefusalSignal("decision_closed", { current: { id: dec.id, state: dec.state } });
	return dec;
}

interface OpenDecisionInput {
	readonly scope: string;
	readonly id: string;
	readonly approval?: unknown;
	readonly expectedVersion?: number;
	readonly foldKey: string;
	readonly askerId: string;
	readonly authority: "owner" | "manager";
	readonly question: string;
	readonly options: readonly string[];
	readonly recommendation?: string;
	readonly card?: Readonly<Record<string, unknown>>;
	readonly reversibleDefault?: string;
	readonly defaultAt?: number;
	readonly waiterId?: string;
	readonly revise?: boolean;
	readonly nowMs: number;
}

export function openHeldConnectorDecision(
	tx: SqliteSyncTx,
	scope: string,
	key: string,
	asker: string,
	now: number,
	cardExpiry?: number,
) {
	const row = tx.get<{
		existingExpiry: number | null;
		action: string;
		thread: string;
		generation: number;
		state: string;
	}>(
		"SELECT h.action,(SELECT json_extract(d.effect_approval,'$.terms.expiresMs') FROM decisions d WHERE d.id=h.decision AND json_extract(d.effect_approval,'$.terms.thread')=p.thread_id AND json_extract(d.effect_approval,'$.terms.generation')=p.generation) AS existingExpiry,p.thread_id AS thread,p.generation,r.state FROM held_connector_approvals h JOIN executive_effects e USING(scope,effect_key) JOIN executive_direct_runs r ON r.id=e.run JOIN executive_principals p ON p.scope=r.scope AND p.thread_id=CASE r.state WHEN 'direct' THEN r.thread WHEN 'mission' THEN r.mission_thread END AND p.active=1 WHERE h.scope=? AND h.effect_key=? AND e.state='held' AND (r.state='mission' OR (r.generation=p.generation AND r.deadline_ms>?))",
		scope,
		key,
		now,
	);
	if (!row) throw new RefusalSignal("not_found");
	const action = JSON.parse(row.action),
		terms = {
			thread: row.thread,
			generation: row.generation,
			effectKey: key,
			action,
			expiresMs: Math.min(
				cardExpiry ?? Infinity,
				row.existingExpiry ?? Infinity,
				action.connector.expiresMs,
			),
		};
	if (terms.expiresMs <= now) throw new RefusalSignal("stale_version");
	const id = `connector-${sha256Hex(canonicalJson([scope, terms])).slice(0, 40)}`;
	const existing = tx.get<DecisionRow>("SELECT * FROM decisions WHERE id=?", id);
	if (existing) {
		if (
			existing.effect_approval !== canonicalJson({ option: "Approve", terms }) ||
			!tx.get(
				"SELECT 1 FROM held_connector_approvals WHERE scope=? AND effect_key=? AND decision=?",
				scope,
				key,
				id,
			)
		)
			throw new RefusalSignal("idempotency_conflict");
		return { decision: existing, folded: true };
	}
	const opened = openOrFoldDecisionSync(tx, {
		scope,
		id,
		foldKey: id,
		askerId: asker,
		authority: "owner",
		question: `Approve ${action.connector.operation} for ${action.connector.target}?`,
		options: ["Decline", "Approve"],
		approval: { option: "Approve", terms },
		nowMs: now,
	});
	tx.run(
		"UPDATE held_connector_approvals SET decision=? WHERE scope=? AND effect_key=?",
		id,
		scope,
		key,
	);
	return opened;
}

export function transferHeldConnectorDecisions(
	tx: SqliteSyncTx,
	scope: string,
	now: number,
	run?: string,
) {
	const pending = tx.all<{
		id: string;
		effect_key: string;
		thread: string;
		expires: number;
		state: string;
	}>(
		`SELECT d.id,h.effect_key,r.thread,d.state,
			min(json_extract(d.effect_approval,'$.terms.expiresMs'),json_extract(h.action,'$.connector.expiresMs')) AS expires
		FROM executive_direct_runs r
		JOIN executive_effects e ON e.run=r.id AND e.state='held'
		JOIN held_connector_approvals h USING(scope,effect_key)
		JOIN decisions d ON json_extract(d.effect_approval,'$.terms.effectKey')=e.effect_key
		  AND json_extract(d.effect_approval,'$.terms.thread')=r.thread
		  AND json_extract(d.effect_approval,'$.terms.generation')=r.generation
		  AND json_extract(d.effect_approval,'$.terms.action')=h.action
		WHERE r.scope=? AND r.state='mission' AND (? IS NULL OR r.id=?)
		  AND (d.state='open' OR (d.state='answered' AND d.answered_option=json_extract(d.effect_approval,'$.option')
		    AND EXISTS(SELECT 1 FROM executive_capabilities c WHERE c.scope=h.scope AND c.effect_key=h.effect_key
		      AND c.beneficiary=r.thread AND c.generation=r.generation AND c.digest=e.digest AND c.revoked=0
		      AND c.expires_ms=json_extract(d.effect_approval,'$.terms.expiresMs'))))
		  AND EXISTS(SELECT 1 FROM missions m WHERE m.id=r.mission AND m.current=1
		    AND m.state NOT IN ('cancelled','settled','superseded'))`,
		scope,
		run ?? null,
		run ?? null,
	);
	const transfers = new Map<string, { expires: number; thread: string }>();
	for (const row of pending) {
		if (row.state === "open") withdrawDecisionSync(tx, row.id, "owner", now);
		transfers.set(row.effect_key, {
			thread: row.thread,
			expires: Math.min(row.expires, transfers.get(row.effect_key)?.expires ?? Infinity),
		});
	}
	for (const [key, { thread, expires }] of transfers) {
		tx.run(
			"DELETE FROM executive_capabilities WHERE scope=? AND effect_key=? AND beneficiary=?",
			scope,
			key,
			thread,
		);
		if (expires > now) openHeldConnectorDecision(tx, scope, key, thread, now, expires);
		else
			tx.run(
				"UPDATE held_connector_approvals SET decision=NULL WHERE scope=? AND effect_key=?",
				scope,
				key,
			);
	}
}

export function openOrFoldDecisionSync(
	tx: SqliteSyncTx,
	input: OpenDecisionInput,
): { readonly decision: DecisionRow; readonly folded: boolean } {
	const card = readCard(input.card ?? {});
	const result = foldDecision(tx, input);
	if (!keepCard(tx, result.decision.id, card, result.folded, input.nowMs)) return result;
	return { decision: getDecisionOrThrow(tx, result.decision.id), folded: true };
}

// invariant(mission-control-05): whoever asked can correct the ask. It stays the same request with its original age, and becomes a new version so an answer to the earlier words is refused.
function reviseDecision(tx: SqliteSyncTx, existing: DecisionRow, input: OpenDecisionInput) {
	const options = canonicalJson(input.options);
	const recommendation = input.recommendation ?? null;
	if (options !== existing.options_json)
		tx.run("DELETE FROM decision_cards WHERE decision_id=?", existing.id);
	if (
		options === existing.options_json &&
		input.question === existing.question &&
		recommendation === existing.recommendation
	)
		return existing;
	tx.run(
		"UPDATE decisions SET question=?,options_json=?,recommendation=?,updated_at=?,version=version+1 WHERE id=?",
		input.question,
		options,
		recommendation,
		input.nowMs,
		existing.id,
	);
	return getDecisionOrThrow(tx, existing.id);
}

function foldDecision(
	tx: SqliteSyncTx,
	input: OpenDecisionInput,
): { readonly decision: DecisionRow; readonly folded: boolean } {
	const approved =
		input.approval === undefined
			? null
			: Schema.decodeUnknownOption(DecisionApproval)(input.approval, { onExcessProperty: "error" });
	if (
		approved &&
		(approved._tag === "None" ||
			unsupportedEffect(approved.value.terms.action) ||
			!input.options.includes(approved.value.option) ||
			input.authority !== "owner" ||
			input.reversibleDefault !== undefined ||
			input.defaultAt !== undefined)
	)
		throw new RefusalSignal("invalid_decision");
	if (
		input.authority === "owner" &&
		!Schema.is(DisplayedDecision)({
			id: input.id,
			version: 1,
			question: input.question,
			options: input.options,
			approval: approved?.value ?? null,
		})
	)
		throw new RefusalSignal("invalid_decision");
	const approval = approved?.value ? canonicalJson(approved.value) : null;
	if (
		!distinctDecisionOptions(input.options) ||
		!input.question.trim() ||
		input.options.length === 0
	) {
		throw new RefusalSignal("invalid_decision", {
			detail: "Decision requires a non-empty question and distinct options.",
		});
	}
	if (input.reversibleDefault !== undefined && !input.options.includes(input.reversibleDefault)) {
		throw new RefusalSignal("invalid_option", {
			detail: `Reversible default '${input.reversibleDefault}' is not in options.`,
		});
	}
	const existing = tx.get<DecisionRow>(
		"SELECT * FROM decisions WHERE fold_key=? AND (state='open' OR (id=? AND version=? AND state='answered')) ORDER BY state='open' DESC LIMIT 1",
		input.foldKey,
		input.id,
		input.expectedVersion ?? -1,
	);
	if (existing) {
		if (input.expectedVersion !== undefined) {
			const old =
				existing.effect_approval &&
				Schema.decodeUnknownSync(DecisionApproval)(JSON.parse(existing.effect_approval));
			if (existing.id !== input.id || existing.version !== input.expectedVersion)
				throw new RefusalSignal("stale_version");
			if (
				existing.asker_id !== input.askerId ||
				existing.authority !== input.authority ||
				!old ||
				old.terms.expiresMs > input.nowMs ||
				!approved?.value ||
				approved.value.terms.expiresMs <= input.nowMs
			)
				throw new RefusalSignal("invalid_decision");
			if (existing.state === "answered") {
				const prev = old.terms;
				const binding = termsDigest(input.scope, prev);
				if (
					existing.answered_option !== old.option ||
					binding !== termsDigest(input.scope, approved.value.terms) ||
					!tx.get(
						"SELECT 1 FROM executive_capabilities c JOIN executive_effects e USING(scope,effect_key,digest) WHERE c.effect_key=? AND c.digest=? AND c.revoked=0 AND c.expires_ms<=? AND e.state='held'",
						prev.effectKey,
						binding,
						input.nowMs,
					)
				)
					throw new RefusalSignal("invalid_decision");
				tx.run(
					"INSERT INTO decision_approval_history VALUES(?,?,?)",
					existing.id,
					existing.version,
					canonicalJson(existing),
				);
			}
			tx.run(
				"UPDATE decisions SET state='open',answered_option=NULL,answered_by=NULL,answered_at=NULL,note=NULL,effect_approval=?,question=?,options_json=?,recommendation=?,updated_at=?,created_at=?,version=version+1 WHERE id=? AND version=? AND state IN ('open','answered')",
				approval,
				input.question,
				canonicalJson(input.options),
				input.recommendation ?? null,
				input.nowMs,
				input.nowMs,
				existing.id,
				input.expectedVersion,
			);
			return { decision: getDecisionOrThrow(tx, existing.id), folded: false };
		}
		if (
			input.revise &&
			existing.asker_id === input.askerId &&
			!existing.effect_approval &&
			!approval
		)
			return { decision: reviseDecision(tx, existing, input), folded: true };
		if (
			existing.effect_approval !== approval ||
			existing.authority !== input.authority ||
			existing.options_json !== canonicalJson(input.options)
		)
			throw new RefusalSignal("invalid_decision");
	} else {
		if (input.expectedVersion !== undefined) throw new RefusalSignal("stale_version");
		tx.run(
			`INSERT INTO decisions(
				id, fold_key, asker_id, authority, state, question, options_json,
				recommendation, reversible_default, default_at, effect_approval,
				consultation_round, consultation_state, version, created_at, updated_at
			) VALUES(?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 0, 'none', 1, ?, ?)`,
			input.id,
			input.foldKey,
			input.askerId,
			input.authority,
			input.question,
			canonicalJson(input.options),
			input.recommendation ?? null,
			input.reversibleDefault ?? null,
			input.defaultAt ?? null,
			approval,
			input.nowMs,
			input.nowMs,
		);
	}
	tx.run(
		"INSERT OR IGNORE INTO decision_waiters(decision_id, waiter_id, parked_at) VALUES(?, ?, ?)",
		existing?.id ?? input.id,
		input.waiterId ?? input.askerId,
		input.nowMs,
	);
	return existing
		? { decision: existing, folded: true }
		: { decision: getDecisionOrThrow(tx, input.id), folded: false };
}

export function openConsultationRoundSync(
	tx: SqliteSyncTx,
	input: {
		readonly decisionId: string;
		readonly expectedVersion: number;
		readonly participants: readonly string[];
		readonly nowMs: number;
	},
): DecisionRow {
	const dec = openDecisionAtVersion(tx, input.decisionId, input.expectedVersion);
	if (dec.consultation_state === "open") {
		throw new RefusalSignal("consultation_pending", {
			current: { id: dec.id, round: dec.consultation_round },
		});
	}
	const nextRound = dec.consultation_round + 1;
	tx.run(
		"UPDATE decisions SET consultation_round = ?, consultation_state = 'open', version = version + 1, updated_at = ? WHERE id = ?",
		nextRound,
		input.nowMs,
		dec.id,
	);
	for (const seatId of input.participants) {
		tx.run(
			"INSERT INTO decision_consultations(decision_id, round, seat_id, position, rationale, posted_at) VALUES(?, ?, ?, NULL, NULL, NULL)",
			dec.id,
			nextRound,
			seatId,
		);
	}
	return getDecisionOrThrow(tx, dec.id);
}

export function postConsultationPositionSync(
	tx: SqliteSyncTx,
	input: {
		readonly decisionId: string;
		readonly round: number;
		readonly seatId: string;
		readonly position: string;
		readonly rationale: string;
		readonly nowMs: number;
	},
): void {
	const dec = getDecisionOrThrow(tx, input.decisionId);
	if (dec.consultation_state !== "open") {
		throw new RefusalSignal("consultation_closed", {
			current: { id: dec.id, consultationState: dec.consultation_state },
		});
	}
	if (dec.consultation_round !== input.round) {
		throw new RefusalSignal("consultation_round", {
			current: { id: dec.id, round: dec.consultation_round },
		});
	}
	const slot = tx.get<{ readonly position: string | null }>(
		"SELECT position FROM decision_consultations WHERE decision_id = ? AND round = ? AND seat_id = ?",
		dec.id,
		input.round,
		input.seatId,
	);
	if (!slot) {
		throw new RefusalSignal("not_consulted", {
			detail: `Seat ${input.seatId} is not a participant in consultation round ${input.round}.`,
		});
	}
	if (slot.position !== null) {
		throw new RefusalSignal("position_already_posted", {
			current: { decisionId: dec.id, round: input.round, seatId: input.seatId },
		});
	}
	tx.run(
		"UPDATE decision_consultations SET position = ?, rationale = ?, posted_at = ? WHERE decision_id = ? AND round = ? AND seat_id = ?",
		input.position,
		input.rationale,
		input.nowMs,
		dec.id,
		input.round,
		input.seatId,
	);
}

export function closeConsultationRoundSync(
	tx: SqliteSyncTx,
	input: {
		readonly decisionId: string;
		readonly expectedVersion: number;
		readonly force?: boolean;
		readonly nowMs: number;
	},
): DecisionRow {
	const dec = decisionAtVersion(tx, input.decisionId, input.expectedVersion);
	if (dec.consultation_state !== "open") {
		throw new RefusalSignal("consultation_closed");
	}
	if (input.force !== true) {
		const pending = tx.get<{ readonly cnt: number }>(
			"SELECT COUNT(*) AS cnt FROM decision_consultations WHERE decision_id = ? AND round = ? AND position IS NULL",
			dec.id,
			dec.consultation_round,
		);
		if ((pending?.cnt ?? 0) > 0) {
			throw new RefusalSignal("positions_pending", {
				current: { decisionId: dec.id, pendingCount: pending?.cnt ?? 0 },
			});
		}
	}
	tx.run(
		"UPDATE decisions SET consultation_state = 'closed', version = version + 1, updated_at = ? WHERE id = ?",
		input.nowMs,
		dec.id,
	);
	return getDecisionOrThrow(tx, dec.id);
}

export function answerDecisionSync(
	tx: SqliteSyncTx,
	input: {
		readonly decisionId: string;
		readonly expectedVersion: number;
		readonly option: string;
		readonly actorId: string;
		readonly actorSeat: "owner" | "chief" | "manager" | "staff";
		readonly chiefAuthorized?: boolean;
		readonly note?: string;
		readonly nowMs: number;
	},
): DecisionRow {
	const dec = openDecisionAtVersion(tx, input.decisionId, input.expectedVersion);
	const owner = dec.authority === "owner";
	if (
		owner
			? input.actorSeat !== "owner" && !(input.actorSeat === "chief" && input.chiefAuthorized)
			: input.actorSeat === "staff"
	)
		throw new RefusalSignal("wrong_seat", {
			detail: owner
				? "Owner-authority decision can only be answered by the owner or an authorized Chief."
				: "Manager-authority decision cannot be answered by a staff seat.",
		});
	const options = JSON.parse(dec.options_json) as readonly string[];
	if (!options.includes(input.option)) {
		throw new RefusalSignal("invalid_option", {
			detail: `Option '${input.option}' is not valid for decision ${dec.id}.`,
			current: { options: [...options] },
		});
	}
	tx.run(
		`UPDATE decisions
		 SET state = 'answered',
			 answered_option = ?,
			 answered_by = ?,
			 answered_at = ?,
			 note = ?,
			 version = version + 1,
			 updated_at = ?
		 WHERE id = ?`,
		input.option,
		input.actorId,
		input.nowMs,
		input.note ?? null,
		input.nowMs,
		dec.id,
	);
	if (owner) acceptInstruction(tx, dec, input.option, input.nowMs);
	return getDecisionOrThrow(tx, dec.id);
}

export function applyReversibleDefaultSync(
	tx: SqliteSyncTx,
	decisionId: string,
	nowMs: number,
): DecisionRow {
	const dec = getDecisionOrThrow(tx, decisionId);
	if (dec.state !== "open") {
		throw new RefusalSignal("decision_closed");
	}
	if (dec.effect_approval || dec.reversible_default === null || dec.default_at === null) {
		throw new RefusalSignal("invalid_decision", {
			detail: "Decision does not have a reversible default configured.",
		});
	}
	if (nowMs < dec.default_at) {
		throw new RefusalSignal("not_due", {
			current: { defaultAt: dec.default_at, nowMs },
		});
	}
	tx.run(
		`UPDATE decisions
		 SET state = 'defaulted',
			 answered_option = ?,
			 answered_by = 'reversible_default',
			 answered_at = ?,
			 version = version + 1,
			 updated_at = ?
		 WHERE id = ?`,
		dec.reversible_default,
		nowMs,
		nowMs,
		dec.id,
	);
	return getDecisionOrThrow(tx, dec.id);
}

export function withdrawDecisionSync(
	tx: SqliteSyncTx,
	decisionId: string,
	actorId: string,
	nowMs: number,
	note?: string,
): DecisionRow {
	const dec = getDecisionOrThrow(tx, decisionId);
	if (dec.state !== "open") {
		throw new RefusalSignal("decision_closed");
	}
	if (dec.asker_id !== actorId && actorId !== "owner") {
		throw new RefusalSignal("not_asker", {
			detail: `Only asker '${dec.asker_id}' or owner may withdraw decision ${dec.id}.`,
		});
	}
	tx.run(
		"UPDATE decisions SET state='withdrawn',note=coalesce(?,note),version=version+1,updated_at=? WHERE id=?",
		note ?? null,
		nowMs,
		dec.id,
	);
	return getDecisionOrThrow(tx, dec.id);
}

export function authorizeEffectCapability(
	tx: SqliteSyncTx,
	scope: string,
	terms: EffectTerms,
	authority: string,
	now: number,
) {
	if (
		unsupportedEffect(terms.action) ||
		terms.expiresMs <= now ||
		tx.get(
			"SELECT 1 FROM held_connector_approvals h JOIN executive_effects e USING(scope,effect_key) JOIN executive_direct_runs r ON r.id=e.run WHERE h.scope=? AND h.effect_key=? AND r.state='mission' AND r.mission_thread<>?",
			scope,
			terms.effectKey,
			terms.thread,
		)
	)
		return false;
	if (terms.action.op === "git_commit") {
		const prepare = tx.get<{ run: string }>(
			"SELECT p.run FROM prepared_commits p JOIN executive_direct_runs r ON r.id=p.run AND p.cause=r.cause WHERE r.scope=? AND r.thread=? AND r.generation=? AND r.state='direct' AND r.deadline_ms>? AND p.terms=?",
			scope,
			terms.thread,
			terms.generation,
			now,
			sha256Hex(canonicalJson(terms.action)),
		);
		if (!prepare) return false;
		tx.run(
			"INSERT OR IGNORE INTO approved_commit_runs VALUES(?,?,?)",
			scope,
			terms.effectKey,
			prepare.run,
		);
		if (
			!tx.get(
				"SELECT 1 FROM approved_commit_runs WHERE scope=? AND effect_key=? AND run=?",
				scope,
				terms.effectKey,
				prepare.run,
			)
		)
			return false;
	}
	const digest = termsDigest(scope, terms);
	tx.run(
		"INSERT INTO executive_capabilities VALUES(?,?,?,?,?,?,?,0) ON CONFLICT(scope,effect_key) DO UPDATE SET expires_ms=excluded.expires_ms,authority_ref=excluded.authority_ref,revoked=0 WHERE executive_capabilities.digest=excluded.digest AND executive_capabilities.authority_ref<>excluded.authority_ref AND executive_capabilities.expires_ms<=? AND EXISTS(SELECT 1 FROM executive_effects e WHERE e.scope=excluded.scope AND e.effect_key=excluded.effect_key AND e.digest=excluded.digest AND e.state='held')",
		scope,
		terms.effectKey,
		terms.thread,
		terms.generation,
		digest,
		terms.expiresMs,
		authority,
		now,
	);
	return !!tx.get(
		"SELECT 1 FROM executive_capabilities WHERE scope=? AND effect_key=? AND digest=? AND authority_ref=? AND revoked=0 AND expires_ms>?",
		scope,
		terms.effectKey,
		digest,
		authority,
		now,
	);
}
export function requireRoomSeat(
	tx: SqliteReadSyncTx,
	scope: string,
	thread: string,
	host: string,
	epoch: number,
	generation?: number,
) {
	const seat = tx.get<{ thread: string; host: string; epoch: number; generation: number }>(
		"SELECT p.thread_id AS thread,m.host_id AS host,m.epoch,p.generation FROM executive_principals p JOIN mission_placements m ON m.thread_id=p.thread_id WHERE p.scope=? AND p.role=? AND p.active=1 AND p.thread_id=? AND m.host_id=? AND m.epoch=? AND (? IS NULL OR p.generation=?) AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=p.scope AND c.seat=p.seat_id)",
		scope,
		scope.startsWith("acct_") ? "chief" : "manager",
		thread,
		host,
		epoch,
		generation ?? null,
		generation ?? null,
	);
	if (!seat) throw new RefusalSignal("invalid_grant");
	return seat;
}
