import type * as Html from "@effect/ui/html/Html";
import { Button, type IconName, renderIcon } from "@hudson/ui";
import type { ResolvedWorkspaceScreen } from "../workspace-views/types.ts";
import { DirectoryListView } from "../workspace-views.ts";
import type { HudsonAppShellProps } from "./types.ts";

const PROJECT_LIMIT = 6;

export const railCompose = <Msg>(h: Html.H<Msg>, onPress: Msg) =>
	Button(h, { variant: "ghost", size: "icon", icon: "compose", ariaLabel: "New thread", onPress })
		.attr("title", "New thread")
		.attr("data-rail-compose", "true");

export function railView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly props: HudsonAppShellProps<Msg>;
		readonly screen: ResolvedWorkspaceScreen;
		readonly onSettings: Msg;
	},
) {
	const { props, screen } = options;
	const { callbacks, history, hydrated, workspace } = props;
	const navigate = callbacks.onNavigate;
	const item = (label: string, icon: IconName, message: Msg, active = false) =>
		Button(h, { variant: "ghost", size: "sm", icon, onPress: message, children: label }).attrs(
			active ? { "aria-current": "page" } : {},
		);
	const waiting = hydrated ? workspace.inbox.accountNeedsYou : 0;
	const listed = (workspace.inbox.coverage?.sources ?? [])
		.filter((s) => s.sourceId.startsWith("proj_"))
		.slice(0, PROJECT_LIMIT);
	return h.div.attr("data-slot", "sidebar-nav").children(
		h.nav.attrs({ "aria-label": "Primary navigation", "data-slot": "primary-nav" }).children(
			props.sidebarState.mode === "compact-sheet"
				? item("New thread", "compose", navigate("/new"), screen.kind === "thread" && screen.isNew)
				: null,
			item("Search", "search", callbacks.onOpenPalette()).attr("data-rail-search", "true"),
			Button(h, {
				variant: "ghost",
				size: "sm",
				icon: "inbox",
				onPress: navigate("/needs-you"),
				ariaLabel: waiting > 0 ? `Inbox ${waiting}, waiting for you across your account` : "Inbox",
				children: [
					h.span.attr("data-slot", "nav-label").children("Inbox"),
					waiting > 0
						? h.span.attr("data-slot", "nav-badge").children(waiting > 99 ? "99+" : String(waiting))
						: null,
				],
			}).attrs(screen.kind === "needs-you" ? { "aria-current": "page" } : {}),
			item("Chief", "salver", navigate("/chief"), screen.kind === "chief"),
			item("Chats", "thread", navigate("/chats"), screen.kind === "chats"),
			h.div.attr("data-slot", "nav-row-with-action").children(
				item(
					"Projects",
					"folder",
					navigate("/projects"),
					screen.kind === "projects" && !listed.some((p) => p.sourceId === screen.projectId),
				),
				workspace.project.roomBinding
					? h.button
							.attrs({
								type: "button",
								"data-slot": "nav-row-action",
								"data-room-action": "open-setup",
								"aria-label": "New project",
								title: "New project",
							})
							.children(renderIcon(h, "plus", { size: 14 }))
					: null,
			),
			listed.map((project) => {
				const active = screen.kind === "projects" && screen.projectId === project.sourceId;
				return h.button
					.key(project.sourceId)
					.attrs({
						type: "button",
						"data-slot": "rail-project",
						title: project.label,
						...(active ? { "aria-current": "page" } : {}),
					})
					.on("click", () => navigate(`/p/${encodeURIComponent(project.sourceId)}`))
					.children(
						h.span
							.attrs({ "data-slot": "rail-project-mark", "aria-hidden": "true" })
							.children(project.label.slice(0, 1).toUpperCase()),
						h.span.children(project.label),
					);
			}),
		),
		DirectoryListView(h, {
			directory: workspace.directory,
			reachByHost: workspace.reachByHost,
			order: workspace.directoryOrder,
			sidebar: true,
			archived: false,
			nowMs: workspace.nowMs,
			activeThreadId: workspace.activeThreadId,
			selectedThreadIds: workspace.selectedThreadIds,
			hydrated,
			onSelectRow: callbacks.onSelectDirectoryRow,
			onNavigateThread: (id) => navigate(`/t/${encodeURIComponent(id)}`),
			onBulkArchive: callbacks.onBulkArchive,
			onUndoArchive: callbacks.onUndoArchive,
			undoAvailable: workspace.undoAvailable,
		}),
		h.nav
			.attrs({ "aria-label": "Workspace settings", "data-slot": "sidebar-footer" })
			.children(
				item("Hosts", "host", navigate("/hosts"), screen.kind === "hosts"),
				item("Settings", "settings", options.onSettings, history.settingsOpen).attr(
					"id",
					"sidebar-settings-trigger",
				),
			),
	);
}
