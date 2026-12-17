import type * as Html from "@effect/ui/html/Html";
import type { Backstage } from "@hudson/protocol/frontstage";
import { Badge, renderIcon, UiStageTrack } from "@hudson/ui";
import { roomAction } from "./setup-view.ts";
import type { ProjectReportData } from "./workspace-views/types.ts";

const MISSION_STATE_LABELS: Readonly<Record<string, string>> = {
	reserved: "Queued",
	running: "Working",
	waiting: "Waiting",
	settled: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};
const VERIFICATION_BADGES: Readonly<Record<string, string>> = {
	verified: "Verified",
	partial: "Partly verified",
};

function missionStages(state: string) {
	const ended = state === "failed" || state === "cancelled";
	const at = state === "reserved" ? 0 : state === "running" || state === "waiting" ? 1 : 2;
	const last = state === "failed" ? "Failed" : state === "cancelled" ? "Cancelled" : "Done";
	return ["Queued", "Working", last].map((label, i) => ({
		label,
		state:
			ended && i === 2
				? (state as "failed" | "cancelled")
				: i < at || state === "settled"
					? ("done" as const)
					: i === at
						? ("current" as const)
						: ("pending" as const),
	}));
}

function briefing<Msg>(h: Html.H<Msg>, report: ProjectReportData, unread: boolean) {
	const badge = VERIFICATION_BADGES[report.verificationStatus];
	return h.article
		.key(report.reportId)
		.attrs({
			"data-receipt-subject": report.reportId,
			"data-slot": "room-briefing",
			"data-verification": report.verificationStatus,
		})
		.children(
			h.div.attr("data-slot", "room-briefing-head").children(
				h.h3.children(report.title),
				badge ? Badge(h, { variant: "secondary", children: badge }) : null,
				unread
					? h.button
							.attrs({
								type: "button",
								"data-slot": "room-briefing-dismiss",
								"data-room-action": "briefing-read",
								"data-room-value": report.reportId,
								"aria-label": `Dismiss briefing: ${report.summary.slice(0, 80)}`,
								title: "Dismiss. It stays under Earlier briefings in Backstage.",
							})
							.children(renderIcon(h, "close", { size: 14 }))
					: null,
			),
			h.p.attr("data-slot", "room-briefing-summary").children(report.summary),
			report.evidence.length
				? h.ul
						.attrs({ "data-slot": "report-evidence-list", "aria-label": "Briefing details" })
						.children(
							report.evidence.map((item) =>
								h.li
									.key(item.id)
									.attrs({
										"data-slot": "report-evidence-item",
										"data-evidence-status": item.status,
									})
									.children(
										h.span.attr("data-slot", "evidence-label").children(item.label),
										item.detail
											? h.span.attr("data-slot", "evidence-detail").children(item.detail)
											: null,
									),
							),
						)
				: null,
		);
}

export function unreadBriefings<Msg>(
	h: Html.H<Msg>,
	reports: readonly ProjectReportData[],
	read: readonly string[] = [],
) {
	const unread = reports.filter((report) => !read.includes(report.reportId));
	if (!unread.length) return null;
	return h.section
		.attrs({ "aria-label": "Mission briefings", "data-slot": "room-briefings" })
		.children(
			h.div
				.attr("data-slot", "room-briefings-head")
				.children(
					h.h2.children(
						unread.length === 1
							? "1 new mission briefing"
							: `${unread.length} new mission briefings`,
					),
					unread.length > 1 ? roomAction(h, "briefing-read-all", "Dismiss all", "", "ghost") : null,
				),
			unread.map((report) => briefing(h, report, true)),
		);
}

export function missionDrawerSections<Msg>(
	h: Html.H<Msg>,
	drawer: Backstage,
	reports: readonly ProjectReportData[] = [],
	read: readonly string[] = [],
) {
	const earlier = reports.filter((report) => read.includes(report.reportId)).reverse();
	return [
		h.section.attr("data-slot", "drawer-section").children(
			h.h3.attr("data-slot", "drawer-section-title").children("Mission progress"),
			drawer.missions.length
				? h.div.attr("data-slot", "drawer-card-list").children(
						drawer.missions.map((m) =>
							h.article
								.key(m.id)
								.attrs({ "data-slot": "drawer-card", "data-receipt-subject": m.id })
								.children(
									h.div.attr("data-slot", "drawer-card-header").children(
										h.h4.children(m.brief),
										Badge(h, {
											variant: "secondary",
											children: MISSION_STATE_LABELS[m.state] ?? m.state,
										}),
									),
									m.generation > 1
										? h.p.attr("data-slot", "drawer-card-meta").children(`Attempt ${m.generation}`)
										: null,
									UiStageTrack(h, { stages: missionStages(m.state) }),
									h.div
										.attr("data-slot", "drawer-row-actions")
										.children(roomAction(h, "log", "Mission log", m.thread, "outline")),
								),
						),
					)
				: h.p.attr("data-slot", "drawer-empty").children("No active missions."),
		),
		earlier.length
			? h.section
					.attrs({ "data-slot": "drawer-section", "aria-label": "Earlier briefings" })
					.children(
						h.h3.attr("data-slot", "drawer-section-title").children("Earlier briefings"),
						h.div
							.attr("data-slot", "drawer-card-list")
							.children(earlier.map((report) => briefing(h, report, false))),
					)
			: null,
	];
}
