import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import { PositiveInt, Ulid } from "@hudson/protocol/ids";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { decode, Key } from "./executive-room.ts";
import type { ProjectGrantClaims } from "./home.ts";
import { RefusalSignal } from "./refusals.ts";
import { validateOwnerStatusUpdate } from "./work.ts";

export function publishExecutiveUpdate(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	op: string,
	raw: unknown,
	requestId: string,
	now: number,
) {
	const requested = op === "requested_briefing";
	const input = decode(
		Schema.Struct({
			missionId: Ulid,
			generation: PositiveInt,
			subject: Key,
			headline: Schema.NonEmptyString.check(Schema.isMaxLength(240)),
			prose: Schema.NonEmptyString.check(Schema.isMaxLength(16384)),
			evidence: Schema.Array(Key).check(Schema.isMaxLength(32)),
			owner_submission_ref: Schema.optionalKey(OwnerSubmissionRef),
		}),
		raw,
	);
	if (requested !== Boolean(input.owner_submission_ref))
		throw new RefusalSignal("invalid_args", {
			detail: requested
				? "requested_briefing needs owner_submission_ref from a history_search hit on the owner's request."
				: "owner_status_update takes no owner_submission_ref; use requested_briefing to answer an owner request.",
		});
	const owner = (a: readonly string[]) => a.includes("*") || a.includes("owner");
	const mission = tx.get<{ audience: string }>(
		"SELECT audience FROM missions WHERE id=? AND generation=? AND current=1",
		input.missionId,
		input.generation,
	);
	if (
		!mission ||
		!owner(JSON.parse(mission.audience)) ||
		!owner(grant.audience) ||
		!["manager", "chief"].includes(grant.seat)
	)
		throw new RefusalSignal("invalid_grant");
	const evidence = new Set(
		tx
			.all<{ digest: string }>(
				"SELECT receipt_digest AS digest FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id WHERE b.mission_id=? AND b.generation=? AND bm.receipt_digest IS NOT NULL UNION SELECT s.digest FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=? AND o.generation=?",
				input.missionId,
				input.generation,
				input.missionId,
				input.generation,
			)
			.map((e) => e.digest),
	);
	const unknown = input.evidence.filter((id) => !evidence.has(id));
	if (unknown.length)
		throw new RefusalSignal("invalid_args", {
			detail: `evidence ${JSON.stringify(unknown.slice(0, 4))} is not a receipt of mission ${input.missionId} generation ${input.generation}.`,
			remedy:
				"Cite only evidenceDigest values from that generation's settlement member_outcomes, or pass evidence: [].",
		});
	validateOwnerStatusUpdate(input.headline, requested ? "" : input.prose);
	const proof = grant.ownerObjective;
	if (
		requested &&
		(!proof ||
			proof.operation !== op ||
			proof.target !== input.subject ||
			proof.payloadDigest !==
				sha256Hex(
					canonicalJson({
						scope: grant.projectId,
						terms: {
							subject: input.subject,
							missionId: input.missionId,
							generation: input.generation,
						},
					}),
				) ||
			canonicalJson(input.owner_submission_ref) !== canonicalJson(proof.submission) ||
			tx.get(
				"SELECT 1 FROM mem_source_tombstones WHERE source_home=? AND thread_id=? AND entry_id=?",
				grant.projectId,
				proof.submission.threadId,
				proof.submission.entryId,
			))
	)
		throw new RefusalSignal("invalid_grant");
	const id = sha256Hex(
		canonicalJson([
			grant.projectId,
			input.missionId,
			input.generation,
			op,
			requested && proof ? proof.submission : requestId,
		]),
	);
	const body = canonicalJson({ ...input, summary: input.prose });
	if (Buffer.byteLength(body) > 32768) throw new RefusalSignal("invalid_args");
	const prev = tx.get<{ body: string }>("SELECT body FROM executive_room_notices WHERE id=?", id);
	if (prev && prev.body !== body) throw new RefusalSignal("idempotency_conflict");
	const deliveryClass = requested ? "requested_briefing" : "pending_periodic";
	tx.run(
		"INSERT OR IGNORE INTO executive_room_notices VALUES(?,?,?,'[\"owner\"]',?)",
		id,
		deliveryClass,
		body,
		now,
	);
	return { id, deliveryClass, generation: input.generation };
}
