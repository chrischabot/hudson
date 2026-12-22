import type * as Html from "@effect/ui/html/Html";
import { buildDirectoryList } from "@hudson/client";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { Button, type IconName, renderIcon } from "@hudson/ui";
import { ThreadIndicator } from "@hudson/ui/thread-indicator";
import { projectAccentSwatch } from "@hudson/ui/tokens";
import { notifyLazyChunkReady } from "../workspace-views/active-screen.ts";
import {
	buildDirectoryTreeItems,
	type DeliverableChip,
	DirectoryListView,
	DirectoryRowItemView,
	partitionQuietFamilies,
} from "../workspace-views/directory.ts";
import type { ResolvedWorkspaceScreen } from "../workspace-views/types.ts";
import {
	type HudsonAppShellProps,
	PLACEMENT_UNDO_BAR_DURATION_MS,
	type PlacementUndoBarProps,
	type PlacementUndoItem,
} from "./types.ts";

export { PLACEMENT_UNDO_BAR_DURATION_MS, type PlacementUndoItem };

let loadedUndoBar: typeof import("./placement-undo-bar.ts") | undefined;
let loadingUndoBar = false;
const loadUndoBar = () => {
	if (!loadedUndoBar && !loadingUndoBar) {
		loadingUndoBar = true;
		void import("./placement-undo-bar.ts").then((m) => {
			loadedUndoBar = m;
			notifyLazyChunkReady();
		});
	}
	return loadedUndoBar;
};

const EDITABLE_UNDO_SELECTOR =
	'input,textarea,select,iframe,[contenteditable],[role="textbox"],.cm-editor,.monaco-editor,dialog';

export function shouldHandlePlacementUndoKey(
	doc: Document | null | undefined,
	event: KeyboardEvent,
): boolean {
	if (event.isComposing || event.key.toLowerCase() !== "z") return false;
	if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
	const active = doc?.activeElement;
	if (active && typeof (active as Element).closest === "function") {
		if ((active as Element).closest(EDITABLE_UNDO_SELECTOR) !== null) return false;
	}
	return true;
}

interface ListedProject {
	readonly id: string;
	readonly label: string;
	readonly status: string;
}

function collectPortfolioProjects<Msg>(props: HudsonAppShellProps<Msg>): readonly ListedProject[] {
	const merged = new Map<string, ListedProject>();
	for (const [id, proj] of props.workspace.directory.projects) {
		if (proj.status === "deleted" || proj.status === "archived") continue;
		merged.set(id, { id, label: proj.name || id, status: proj.status });
	}
	for (const source of props.workspace.inbox.coverage?.sources ?? []) {
		if (!source.sourceId.startsWith("proj_")) continue;
		if (!merged.has(source.sourceId)) {
			merged.set(source.sourceId, {
				id: source.sourceId,
				label: source.label || source.sourceId,
				status: "active",
			});
		}
	}
	return Array.from(merged.values());
}

export const railCompose = <Msg>(h: Html.H<Msg>, onPress: Msg) =>
	Button(h, { variant: "ghost", size: "icon", icon: "compose", ariaLabel: "New thread", onPress })
		.attr("title", "New thread")
		.attr("data-rail-compose", "true");

export function railView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly props: HudsonAppShellProps<Msg> & {
			readonly placementUndo?: PlacementUndoBarProps<Msg> | undefined;
			readonly deliverablesByThread?: ReadonlyMap<string, readonly DeliverableChip[]> | undefined;
			readonly onOpenDeliverable?: ((chip: DeliverableChip, threadId: string) => Msg) | undefined;
		};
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
	const listedProjects = collectPortfolioProjects(props);
	const projectIds = new Set(listedProjects.map((project) => project.id));

	const threadsByProject = new Map<string, ThreadSummary[]>();
	for (const thread of workspace.directory.threads.values()) {
		if (thread.lifecycle === "deleted" || thread.lifecycle === "archived") continue;
		if (thread.container.kind !== "project") continue;
		if (!projectIds.has(thread.container.projectId)) continue;
		const bucket = threadsByProject.get(thread.container.projectId) ?? [];
		bucket.push(thread);
		threadsByProject.set(thread.container.projectId, bucket);
	}

	const placementUndo = props.placementUndo;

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
					screen.kind === "projects" && !listedProjects.some((p) => p.id === screen.projectId),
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
			listedProjects.map((project) => {
				const active = screen.kind === "projects" && screen.projectId === project.id;
				const swatch = projectAccentSwatch(project.id, props.theme);
				const projectThreads = threadsByProject.get(project.id) ?? [];
				const built = buildDirectoryList(
					{
						...workspace.directory,
						threads: new Map(projectThreads.map((t) => [t.threadId, t])),
					},
					{
						order: workspace.directoryOrder,
						workspace: null,
						archived: false,
						reachByHost: workspace.reachByHost,
						nowMs: workspace.nowMs,
					},
				);
				let waitingCount = 0;
				let runningCount = 0;
				for (const thread of projectThreads) {
					const st = built.statusByThread.get(thread.threadId);
					const att = thread.attention;
					const hasAttention =
						att.approvals + att.questions + att.planReviews + att.secrets + att.decisions > 0;
					if (st?.status === "input" || thread.activity.kind === "waiting_user" || hasAttention) {
						waitingCount += 1;
					} else if (
						st?.status === "running" ||
						st?.status === "starting" ||
						thread.activity.kind === "running"
					) {
						runningCount += 1;
					}
				}
				const orderedIds = [...built.model.pinned, ...built.model.groups.flatMap((g) => g.rows)];
				const orderedThreads = orderedIds.flatMap((id) => {
					const t = workspace.directory.threads.get(id);
					return t ? [t] : [];
				});
				const treeItems = buildDirectoryTreeItems(orderedThreads, workspace.directory, {
					deliverablesByThread: props.deliverablesByThread,
				});
				const { visible, folded, quietFamilyCount, quietIds } = partitionQuietFamilies(
					treeItems,
					built.statusByThread,
					workspace.nowMs,
					workspace.activeThreadId,
				);
				const renderProjectRow = (treeItem: (typeof treeItems)[number], quiet: boolean) =>
					DirectoryRowItemView(h, {
						item: treeItem,
						directory: workspace.directory,
						status: built.statusByThread.get(treeItem.thread.threadId),
						reach: workspace.reachByHost.get(treeItem.thread.hostId),
						quiet,
						sidebar: true,
						activeThreadId: workspace.activeThreadId,
						selectedThreadIds: workspace.selectedThreadIds,
						onSelectRow: callbacks.onSelectDirectoryRow,
						onNavigateThread: (id) => navigate(`/t/${encodeURIComponent(id)}`),
						onOpenDeliverable: props.onOpenDeliverable,
						onNavigateHref: navigate,
					});

				return h.div
					.key(project.id)
					.attrs({
						"data-slot": "rail-project-card",
						"data-project-id": project.id,
						"data-warp-hue": String(swatch.index),
					})
					.style({ "--warp": swatch.accent })
					.children(
						h.button
							.attrs({
								type: "button",
								"data-slot": "rail-project",
								title: project.label,
								...(active ? { "aria-current": "page" } : {}),
							})
							.on("click", () => navigate(`/p/${encodeURIComponent(project.id)}`))
							.children(
								h.span
									.attrs({ "data-slot": "rail-project-mark", "aria-hidden": "true" })
									.children(project.label.slice(0, 1).toUpperCase()),
								h.span.attr("data-slot", "rail-project-name").children(project.label),
								waitingCount > 0 || runningCount > 0
									? h.span.attr("data-slot", "rail-project-counts").children(
											waitingCount > 0
												? h.span
														.attrs({
															"data-slot": "rail-project-count",
															"data-count-kind": "waiting",
															"aria-label": `${waitingCount} waiting`,
														})
														.children(
															ThreadIndicator(h, {
																shape: "diamond",
																tone: "warning",
																size: 10,
																staticOnly: true,
															}),
															h.span.children(String(waitingCount)),
														)
												: null,
											runningCount > 0
												? h.span
														.attrs({
															"data-slot": "rail-project-count",
															"data-count-kind": "running",
															"aria-label": `${runningCount} running`,
														})
														.children(
															ThreadIndicator(h, {
																shape: "arc",
																tone: "text",
																size: 10,
																staticOnly: true,
															}),
															h.span.children(String(runningCount)),
														)
												: null,
										)
									: null,
							),
						hydrated && treeItems.length > 0
							? h.ul
									.attrs({
										"data-slot": "rail-project-tree",
										"aria-label": `${project.label} threads`,
									})
									.children(
										visible.map((treeItem) =>
											renderProjectRow(treeItem, quietIds.has(treeItem.thread.threadId)),
										),
									)
							: null,
						hydrated && folded.length > 0
							? h.details
									.attr("data-slot", "directory-quiet-fold")
									.children(
										h.summary
											.attr("data-slot", "directory-quiet-toggle")
											.children(`${quietFamilyCount} idle`),
										h.ul
											.attrs({ "aria-label": `${quietFamilyCount} idle threads` })
											.children(folded.map((treeItem) => renderProjectRow(treeItem, true))),
									)
							: null,
					);
			}),
		),
		DirectoryListView(h, {
			directory: workspace.directory,
			reachByHost: workspace.reachByHost,
			order: workspace.directoryOrder,
			sidebar: true,
			excludeProjectIds: projectIds,
			deliverablesByThread: props.deliverablesByThread,
			onOpenDeliverable: props.onOpenDeliverable,
			onNavigateHref: navigate,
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
		placementUndo !== undefined
			? (loadUndoBar()?.PlacementUndoBar(h, placementUndo) ?? null)
			: null,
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
