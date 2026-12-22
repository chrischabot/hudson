import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Badge, Empty, renderIcon } from "@hudson/ui";
import type * as Scope from "effect/Scope";
import type { AppWorkspaceData } from "./types.ts";

type ProjectRow = {
	readonly id: string;
	readonly name: string;
	readonly status: string;
	readonly draft?: string;
	readonly runningCount: number;
	readonly waitingCount: number;
	readonly highestRank: number;
	readonly blocked: boolean;
	readonly prReadyCount: number;
	readonly prBlockedCount: number;
	readonly prTotalCount: number;
	readonly latestDevelopment?: string;
};

const DRAFT_LABELS: Readonly<Record<string, string>> = {
	preview: "Draft",
	confirmed: "Starting",
};

const RANK_TONE_COLOR: Readonly<Record<number, string>> = {
	4: "var(--mc-dot, #c5500b)",
	3: "var(--mc-warn, #9a3412)",
	2: "var(--mc-focus, #2458c6)",
	1: "var(--mc-quiet, #696a72)",
};

function projectRows(data: AppWorkspaceData): readonly ProjectRow[] {
	const base = new Map<
		string,
		{ readonly id: string; readonly name: string; readonly status: string; readonly draft?: string }
	>();
	for (const [id, item] of data.directory.projects)
		base.set(id, { id, name: item.name, status: item.status });
	const current = data.project;
	if (current.projectId?.startsWith("proj_") && current.projectName)
		base.set(current.projectId, {
			id: current.projectId,
			name: current.projectName,
			status: current.projectStatus ?? base.get(current.projectId)?.status ?? "active",
		});
	for (const item of current.setupDirectory ?? []) {
		const known = base.get(item.id);
		base.set(item.id, {
			id: item.id,
			name: item.name || known?.name || "Untitled project",
			status: item.status ?? known?.status ?? "active",
			...(item.state !== "active" ? { draft: item.state } : {}),
		});
	}

	const stats = new Map<
		string,
		{
			runningCount: number;
			waitingCount: number;
			highestRank: number;
			blocked: boolean;
			prReadyCount: number;
			prBlockedCount: number;
			prTotalCount: number;
		}
	>();
	const ensureStats = (projectId: string) => {
		let entry = stats.get(projectId);
		if (!entry) {
			entry = {
				runningCount: 0,
				waitingCount: 0,
				highestRank: 0,
				blocked: false,
				prReadyCount: 0,
				prBlockedCount: 0,
				prTotalCount: 0,
			};
			stats.set(projectId, entry);
		}
		return entry;
	};

	for (const thread of data.directory.threads.values()) {
		if (thread.lifecycle === "deleted" || thread.lifecycle === "archived") continue;
		const projectId =
			thread.container.kind === "project" &&
			"projectId" in thread.container &&
			typeof thread.container.projectId === "string"
				? thread.container.projectId
				: typeof thread.projectId === "string"
					? thread.projectId
					: undefined;
		if (!projectId) continue;
		const entry = ensureStats(projectId);
		if (thread.activity.kind === "running") entry.runningCount += 1;
		if (thread.activity.kind === "failed" || thread.activity.kind === "suspended") {
			entry.blocked = true;
		}
		const att = thread.attention;
		const attentionCount =
			att.approvals + att.questions + att.planReviews + att.secrets + att.decisions;
		if (attentionCount > 0 || thread.activity.kind === "waiting_user") {
			entry.waitingCount += Math.max(1, attentionCount);
			if (entry.highestRank < 2) entry.highestRank = 2;
		}
		for (const chip of data.deliverablesByThread?.get(thread.threadId) ?? []) {
			if (chip.kind !== "pr") continue;
			entry.prTotalCount += 1;
			if (chip.status === "ready" || chip.status === "merged") entry.prReadyCount += 1;
			else if (chip.status === "blocked" || chip.status === "failed") {
				entry.prBlockedCount += 1;
				entry.blocked = true;
			}
		}
	}

	const inboxCountedByProject = new Map<string, number>();
	for (const item of data.inbox.shown) {
		if (item.tab !== "needs_you" || !item.projectId) continue;
		const entry = ensureStats(item.projectId);
		inboxCountedByProject.set(item.projectId, (inboxCountedByProject.get(item.projectId) ?? 0) + 1);
		if (item.priority.level > entry.highestRank) entry.highestRank = item.priority.level;
		if (item.kind === "failure") entry.blocked = true;
	}
	for (const [projectId, count] of inboxCountedByProject) {
		const entry = ensureStats(projectId);
		if (count > entry.waitingCount) entry.waitingCount = count;
	}

	const leading = data.inbox.leading;
	return Array.from(base.values())
		.filter((row) => row.status !== "deleted")
		.map((row) => {
			const entry = ensureStats(row.id);
			return {
				...row,
				...entry,
				...(leading && leading.scope === row.id ? { latestDevelopment: leading.text } : {}),
			};
		});
}

function projectEntry<Msg>(h: Html.H<Msg>, row: ProjectRow) {
	const rankColor = RANK_TONE_COLOR[row.highestRank] ?? "var(--mc-quiet, #696a72)";
	const prSummary =
		row.prTotalCount > 0
			? row.prBlockedCount > 0
				? `${row.prBlockedCount} PR blocked`
				: `${row.prReadyCount}/${row.prTotalCount} PR ready`
			: null;
	return h.button
		.key(row.id)
		.attrs({
			type: "button",
			"data-slot": "project-entry",
			"data-project-status": row.status,
			"data-project-blocked": row.blocked ? "true" : "false",
			"data-project-rank": String(row.highestRank),
			"data-room-action": row.draft ? "review-setup" : "open-project",
			"data-room-value": row.id,
		})
		.children(
			h.div
				.attr("data-slot", "project-entry-head")
				.children(
					renderIcon(h, "folder", { size: 16 }),
					h.span.attr("data-slot", "project-entry-name").children(row.name),
					row.draft
						? Badge(h, { variant: "secondary", children: DRAFT_LABELS[row.draft] ?? "Draft" })
						: row.status === "paused"
							? Badge(h, { variant: "outline", children: "Paused" })
							: null,
					row.blocked
						? Badge(h, { variant: "destructive", children: "Blocked" }).attr(
								"data-slot",
								"project-blocked-badge",
							)
						: null,
				),
			row.runningCount > 0 || row.waitingCount > 0 || prSummary !== null
				? h.div.attr("data-slot", "project-entry-metrics").children(
						row.runningCount > 0
							? h.span
									.attr("data-slot", "project-metric-running")
									.children(`${row.runningCount} running`)
							: null,
						row.waitingCount > 0
							? h.span
									.attrs({
										"data-slot": "project-metric-waiting",
										"data-rank": String(row.highestRank),
									})
									.style({ color: rankColor, fontWeight: "600" })
									.children(`${row.waitingCount} waiting`)
							: null,
						prSummary !== null
							? h.span.attr("data-slot", "project-metric-pr").children(prSummary)
							: null,
					)
				: null,
			row.latestDevelopment !== undefined
				? h.p.attr("data-slot", "project-entry-development").children(row.latestDevelopment)
				: null,
		);
}

export function ProjectsIndexView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: AppWorkspaceData;
		readonly canCreate: boolean;
		readonly overlays: View.Input<Msg, Scope.Scope>;
	},
) {
	const rows = projectRows(options.data);
	const current = rows.filter((row) => row.status !== "archived");
	const archived = rows.filter((row) => row.status === "archived");
	return h.section.attr("data-slot", "projects-index").children(
		h.header.attr("data-slot", "index-header").children(
			h.h1.children("Projects"),
			options.canCreate
				? h.button
						.attrs({
							type: "button",
							"data-slot": "room-action-button",
							"data-variant": "primary",
							"data-room-action": "open-setup",
						})
						.children("New project")
				: null,
		),
		current.length
			? h.section
					.attrs({ "data-slot": "project-list", "aria-label": "Active projects" })
					.children(current.map((row) => projectEntry(h, row)))
			: Empty(h, {
					icon: "folder",
					title: archived.length ? "No active projects" : "No projects yet",
					description: options.canCreate
						? "Choose New project and describe what you want done. Hudson proposes a team for you to review before anything starts."
						: "Projects you start from the Chief room appear here.",
				}),
		archived.length
			? h.section
					.attrs({ "aria-label": "Archived projects" })
					.children(
						h.h2.attr("data-slot", "project-list-heading").children("Archived"),
						h.div
							.attr("data-slot", "project-list")
							.children(archived.map((row) => projectEntry(h, row))),
					)
			: null,
		options.overlays,
	);
}

export function projectLifecycleMenuItems<Msg>(h: Html.H<Msg>, scope: string, status?: string) {
	const item = (action: string, icon: "stop" | "rotate-ccw" | "inbox", label: string) =>
		h.button
			.attrs({
				type: "button",
				"data-slot": "menu-action-item",
				"data-room-action": action,
				"data-room-value": scope,
				popovertarget: "thread-action-menu",
				popovertargetaction: "hide",
			})
			.children(renderIcon(h, icon, { size: 15 }), h.span.children(label));
	if (!scope.startsWith("proj_")) return [];
	if (status === "archived") return [item("project-resume", "rotate-ccw", "Restore project")];
	return [
		status === "paused"
			? item("project-resume", "rotate-ccw", "Resume project")
			: item("project-pause", "stop", "Pause project"),
		item("project-archive", "inbox", "Archive project"),
	];
}
