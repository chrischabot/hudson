import { MissionReview } from "@hudson/protocol/agents";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { MissionSettlementFields, WorkerContract } from "@hudson/protocol/executive";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { latestBySlot, readMissionPlan, stageMembers } from "./mission-plan.ts";
import { RefusalSignal } from "./refusals.ts";

const Review = Schema.fromJsonString(MissionReview);

export const reviewOf = (
	tx: SqliteReadSyncTx,
	missionId: string,
	generation: number,
	runId: string,
): MissionReview | undefined => {
	const row = tx.get<{ body_json: string }>(
		"SELECT body_json FROM mission_reviews WHERE mission_id=? AND generation=? AND run_id=?",
		missionId,
		generation,
		runId,
	);
	return row && Schema.decodeUnknownSync(Review)(row.body_json);
};

export function recordReview(
	tx: SqliteSyncTx,
	mission: { readonly id: string; readonly generation: number },
	member: { readonly contract: WorkerContract; readonly runId: string },
	review: MissionReview,
	now: number,
): void {
	if (member.contract.role !== "reviewer")
		throw new RefusalSignal("wrong_seat", {
			detail: "Only a reviewer who did not write the work can give a verdict on it.",
		});
	if (!member.contract.inputs?.includes(review.digest))
		throw new RefusalSignal("invalid_args", {
			detail: "This reviewer was asked to check a different version.",
		});
	const prior = reviewOf(tx, mission.id, mission.generation, member.runId);
	if (prior && canonicalJson(prior) !== canonicalJson(review))
		throw new RefusalSignal("idempotency_conflict", {
			detail: "This reviewer has already given its verdict. A new check needs a new reviewer.",
		});
	tx.run(
		"INSERT OR IGNORE INTO mission_reviews(mission_id,generation,run_id,digest,body_json,created_ms) VALUES(?,?,?,?,?,?)",
		mission.id,
		mission.generation,
		member.runId,
		review.digest,
		canonicalJson(review),
		now,
	);
}

export function teamReturns(tx: SqliteReadSyncTx, missionId: string, generation: number) {
	const plan = readMissionPlan(tx, missionId);
	if (!plan) return [];
	const stages = [...plan.stages.map(({ asked }) => asked.stage as string), "integrate"];
	return stages.flatMap((stage) =>
		stageMembers(tx, missionId, stage).flatMap(({ contract, row }) =>
			row.terminal_state === null
				? []
				: [
						{
							stage,
							...(contract.slot ? { slot: contract.slot } : {}),
							outcome: row.terminal_state,
							artifact_refs: tx.all<{ digest: string; name: string }>(
								"SELECT digest,name FROM mission_artifacts WHERE mission=? AND generation=? AND run=? ORDER BY digest",
								missionId,
								generation,
								row.child_run_id,
							),
							verdict: reviewOf(tx, missionId, generation, row.child_run_id)?.disposition ?? null,
						},
					],
		),
	);
}

const passes = (review: MissionReview) =>
	review.disposition !== "changes_requested" &&
	review.findings.every((finding) => finding.severity !== "blocking") &&
	review.caveats.every((caveat) => caveat.resolved);

// invariant(mission-control-11): every requested slot needs its own current verdict on the delivered version. A late approval never hides an objection, and losing a reviewer never lowers the number asked for.
export function requireTeamFinished(
	tx: SqliteReadSyncTx,
	missionId: string,
	generation: number,
	packet: Pick<typeof MissionSettlementFields.Type, "artifact_refs" | "outcome">,
): void {
	const plan = readMissionPlan(tx, missionId);
	if (!plan || packet.outcome !== "succeeded") return;
	const open: string[] = [];
	for (const { asked } of plan.stages) {
		const slots = latestBySlot(stageMembers(tx, missionId, asked.stage));
		for (let slot = 1; slot <= asked.count; slot += 1) {
			const member = slots.get(slot);
			if (asked.stage === "build") {
				if (member?.row.terminal_state !== "succeeded") open.push(`build ${slot} is not finished`);
				continue;
			}
			const review = member && reviewOf(tx, missionId, generation, member.row.child_run_id);
			if (!review) open.push(`review ${slot} has no verdict`);
			else if (!packet.artifact_refs.includes(review.digest))
				open.push(`review ${slot} checked a version you are not delivering`);
			else if (!passes(review)) open.push(`review ${slot} has an unresolved objection`);
		}
	}
	const delivered = packet.artifact_refs.filter((digest) =>
		[...latestBySlot(stageMembers(tx, missionId, "review")).values()].some(
			({ contract }) => contract.inputs?.[0] === digest,
		),
	);
	if (plan.stages.some(({ asked }) => asked.stage === "review") && delivered.length > 1)
		open.push("the reviewers checked different versions");
	if (open.length > 0)
		throw new RefusalSignal("review_pending", {
			detail: `The team the owner asked for is not finished: ${open.join("; ")}. Finish it, or settle as partial and say what is missing.`,
		});
}
