import { ProjectBriefingFeed } from "@hudson/client";
import * as Schema from "effect/Schema";
import type { ProjectReportData } from "./workspace-views.ts";

const BRIEFING_TITLES = {
	succeeded: "Mission completed",
	partial: "Mission partly completed",
	failed: "Mission failed",
	cancelled: "Mission cancelled",
} as const;

const BRIEFING_MEMBER_OUTCOMES: Readonly<Record<string, string>> = {
	succeeded: "finished",
	partial: "partly finished",
	failed: "failed",
	cancelled: "cancelled",
	superseded: "replaced by a later attempt",
};

export function briefingReports(raw: unknown) {
	const feed = Schema.decodeUnknownSync(ProjectBriefingFeed)(raw);
	const reports = feed.packets.map((packet): ProjectReportData => {
		const members = packet.member_outcomes ?? [];
		return {
			reportId: `${packet.missionId}/${packet.generation}`,
			title: BRIEFING_TITLES[packet.outcome],
			summary: packet.outcome_summary,
			verificationStatus:
				packet.outcome === "failed"
					? "failed"
					: packet.outcome === "succeeded" &&
							members.length &&
							members.every((m) => m.outcome === "succeeded" && m.evidenceDigest)
						? "verified"
						: members.some((m) => m.evidenceDigest)
							? "partial"
							: "unverified",
			acceptanceStatus: "delivered",
			evidence: [
				...members.map((m) => ({
					id: `${m.generation}/${m.run}`,
					label: `Attempt ${m.generation}: ${BRIEFING_MEMBER_OUTCOMES[m.outcome] ?? m.outcome}`,
					kind: "log" as const,
					status: m.outcome === "failed" ? ("failed" as const) : ("info" as const),
					...(m.evidenceDigest ? { detail: `Receipt SHA-256 ${m.evidenceDigest}` } : {}),
				})),
				...[
					...packet.goal_progress.map((line) => ["Progress", line] as const),
					...packet.metrics_delta.map((line) => ["Change", line] as const),
					...packet.risks_and_stalls.map((line) => ["Risk", line] as const),
				]
					.filter(([, line]) => line.trim() !== packet.outcome_summary.trim())
					.map(([kind, line], index) => ({
						id: `line/${index}`,
						label: `${kind}: ${line}`,
						kind: "log" as const,
						status: "info" as const,
					})),
				...packet.artifact_refs.map((ref) => ({
					id: ref,
					label: `Attached file ${ref.slice(0, 12)}`,
					kind: "artifact" as const,
					status: "info" as const,
				})),
			],
		};
	});
	return { projectId: feed.projectId, seq: feed.seq, reports };
}
