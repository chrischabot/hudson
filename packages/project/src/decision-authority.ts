import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { decisionViewRef, RoomSeat, SpendCeiling } from "@hudson/protocol/decisions-executive";
import { DecisionApproval } from "@hudson/protocol/executive-effects";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { shownDecision } from "./decision-shown.ts";
import { withheldAnswer } from "./decision-sources.ts";
import { authorizeEffectCapability, getDecisionOrThrow, requireRoomSeat } from "./decisions.ts";
import type { ApplyRequest } from "./home.ts";
import { RefusalSignal } from "./refusals.ts";

export function resolveDecisionAuthority(tx: SqliteSyncTx, request: ApplyRequest, now: number) {
	const { args, grant } = request;
	const decision = getDecisionOrThrow(tx, String(args.decisionId));
	if (decision.authority !== "owner") return;
	const proof = grant.ownerObjective;
	const constraints = decision.effect_approval
		? Schema.decodeUnknownSync(DecisionApproval)(JSON.parse(decision.effect_approval))
		: null;
	let displayedDigest: string | undefined;
	let cap: SpendCeiling | undefined;
	const { card, facts } = shownDecision(tx, grant.projectId, decision, now);
	if (args.displayedDigest !== undefined) {
		displayedDigest = card ? decisionViewRef(grant.projectId, card).digest : undefined;
		if (displayedDigest !== args.displayedDigest) throw new RefusalSignal("stale_version");
	}
	const withheld = withheldAnswer(facts, args.optionIndex);
	if (withheld) throw new RefusalSignal("invalid_option", { detail: withheld });
	if (args.cap !== undefined) {
		const decoded = Schema.decodeUnknownOption(SpendCeiling)(args.cap, {
			onExcessProperty: "error",
		});
		const action = constraints?.terms.action;
		if (
			!displayedDigest ||
			decoded._tag === "None" ||
			constraints?.option !== args.option ||
			action?.op !== "spend" ||
			action.currency !== decoded.value.currency ||
			action.amountMinor > decoded.value.amountMinor
		)
			throw new RefusalSignal("invalid_grant");
		cap = decoded.value;
	}
	const roomSeat =
		args.roomSeat === undefined ? undefined : Schema.decodeUnknownSync(RoomSeat)(args.roomSeat);
	if (roomSeat)
		requireRoomSeat(
			tx,
			grant.projectId,
			roomSeat.thread,
			roomSeat.host,
			roomSeat.epoch,
			roomSeat.generation,
		);
	const labels = JSON.parse(decision.options_json) as string[];
	if (
		(roomSeat || args.optionIndex !== undefined) &&
		(!Number.isInteger(args.optionIndex) || labels[Number(args.optionIndex)] !== args.option)
	)
		throw new RefusalSignal("invalid_option");
	const terms = {
		...(args.optionIndex !== undefined ? { optionIndex: args.optionIndex } : {}),
		...(roomSeat ? { roomSeat } : {}),
		decisionId: decision.id,
		expectedVersion: args.expectedVersion,
		option: args.option,
		constraints,
		...(displayedDigest ? { displayedDigest } : {}),
		...(cap ? { cap } : {}),
	};
	if (
		!proof ||
		(grant.seat !== "owner" && grant.seat !== "chief") ||
		!args.owner_submission_ref ||
		canonicalJson(args.owner_submission_ref) !== canonicalJson(proof.submission) ||
		proof.operation !== "decision_answer" ||
		proof.target !== decision.id ||
		proof.payloadDigest !== sha256Hex(canonicalJson({ scope: grant.projectId, terms })) ||
		tx.get(
			"SELECT 1 FROM mem_source_tombstones WHERE source_home=? AND thread_id=? AND entry_id=?",
			grant.projectId,
			proof.submission.threadId,
			proof.submission.entryId,
		)
	)
		throw new RefusalSignal("invalid_grant");
	if (!constraints || constraints.option !== args.option) return;
	const a = constraints.terms;
	if (
		now >= a.expiresMs ||
		!tx.get(
			"SELECT 1 FROM executive_principals p WHERE p.scope=? AND p.thread_id=? AND p.generation=? AND p.active=1 AND (p.role='ops' OR (p.role='mission' AND EXISTS(SELECT 1 FROM executive_direct_runs r JOIN missions m ON m.id=r.mission AND m.current=1 AND m.generation=p.generation AND m.state NOT IN ('cancelled','settled','superseded') WHERE r.scope=p.scope AND r.state='mission' AND r.mission_thread=p.thread_id)))",
			grant.projectId,
			a.thread,
			a.generation,
		)
	)
		throw new RefusalSignal("invalid_grant");
	if (
		!authorizeEffectCapability(
			tx,
			grant.projectId,
			a,
			sha256Hex(canonicalJson(proof.submission)),
			now,
		)
	)
		throw new RefusalSignal("idempotency_conflict");
}
