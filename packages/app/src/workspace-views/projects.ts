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
};
const DRAFT_LABELS: Readonly<Record<string, string>> = {
	preview: "Draft",
	confirmed: "Starting",
};

function projectRows(data: AppWorkspaceData): readonly ProjectRow[] {
	const rows = new Map<string, ProjectRow>();
	for (const [id, item] of data.directory.projects)
		rows.set(id, { id, name: item.name, status: item.status });
	const current = data.project;
	if (current.projectId?.startsWith("proj_") && current.projectName)
		rows.set(current.projectId, {
			id: current.projectId,
			name: current.projectName,
			status: current.projectStatus ?? rows.get(current.projectId)?.status ?? "active",
		});
	for (const item of current.setupDirectory ?? []) {
		const known = rows.get(item.id);
		rows.set(item.id, {
			id: item.id,
			name: item.name || known?.name || "Untitled project",
			status: item.status ?? known?.status ?? "active",
			...(item.state !== "active" ? { draft: item.state } : {}),
		});
	}
	return Array.from(rows.values()).filter((row) => row.status !== "deleted");
}

function projectEntry<Msg>(h: Html.H<Msg>, row: ProjectRow) {
	return h.button
		.key(row.id)
		.attrs({
			type: "button",
			"data-slot": "project-entry",
			"data-project-status": row.status,
			"data-room-action": row.draft ? "review-setup" : "open-project",
			"data-room-value": row.id,
		})
		.children(
			renderIcon(h, "folder", { size: 16 }),
			h.span.children(row.name),
			row.draft
				? Badge(h, { variant: "secondary", children: DRAFT_LABELS[row.draft] ?? "Draft" })
				: row.status === "paused"
					? Badge(h, { variant: "outline", children: "Paused" })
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
