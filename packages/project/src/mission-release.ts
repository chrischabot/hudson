import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { openOrFoldDecisionSync } from "./decisions.ts";
import { readMissionPlan, stageMembers } from "./mission-plan.ts";
import { reviewOf } from "./mission-reviews.ts";

const RELEASE = ["Yes, this version", "Not yet"];

const clip = (text: string, limit: number) => {
	const line = text.trim().split("\n", 1)[0]?.trim() ?? "";
	return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

// invariant(mission-control-11): finished work the owner asked to see first waits for their answer about that exact version. Independent checks never stand in for it.
export function askBeforeRelease(
	tx: SqliteSyncTx,
	scope: string,
	mission: { readonly id: string; readonly generation: number; readonly mission_thread_id: string },
	packet: {
		readonly outcome: string;
		readonly outcome_summary: string;
		readonly artifact_refs: readonly string[];
	},
	brief: string,
	now: number,
): void {
	const plan = readMissionPlan(tx, mission.id);
	const [delivered] = packet.artifact_refs;
	if (!plan?.showFirst || packet.outcome !== "succeeded" || !delivered) return;
	const review = plan.stages.find(({ asked }) => asked.stage === "review");
	const returned = stageMembers(tx, mission.id, "review").flatMap(({ row }) => {
		const given = reviewOf(tx, mission.id, mission.generation, row.child_run_id);
		return given?.disposition === "changes_requested" ? given.findings : [];
	})[0];
	const id = `release-${sha256Hex(canonicalJson([mission.id, mission.generation, packet.artifact_refs])).slice(0, 40)}`;
	openOrFoldDecisionSync(tx, {
		scope,
		id,
		foldKey: id,
		askerId: mission.mission_thread_id,
		authority: "owner",
		question: "It’s ready. Can it go out?",
		options: RELEASE,
		card: {
			card: {
				title: clip(brief, 80),
				context: [clip(packet.outcome_summary, 600)],
				evidence: packet.artifact_refs.slice(0, 12).map((artifact, index) => ({
					label:
						index > 0
							? "Also included"
							: review
								? `Checked by ${review.asked.count} × ${review.target?.name ?? review.asked.agent ?? "Hudson"}`
								: "The finished version",
					outcome: index === 0 && review ? ("passed" as const) : ("reported" as const),
					artifact,
					...(index === 0 && returned
						? {
								detail: `An earlier version was sent back and fixed: ${clip(returned.consequence, 400)}`,
							}
						: {}),
				})),
			},
		},
		nowMs: now,
	});
}
