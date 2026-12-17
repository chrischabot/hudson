import type * as Html from "@effect/ui/html/Html";
import { Banner, Button, Empty, renderIcon, type ThemeMode } from "@hudson/ui";
import { threadAgentControls } from "../agents/thread-control.ts";
import {
	frontstageHeaderControls,
	frontstageInlineContent,
	frontstageOverlays,
	type RoomExtrasRenderer,
} from "../frontstage-view.ts";
import { besideSlot, boardSlot, inboxSlot, planSlot } from "../inbox/slot.ts";
import { unreadBriefings } from "../mission-briefings-view.ts";
import type { RowRenderInstrumentation } from "../runtime.ts";
import { DirectoryListView } from "./directory.ts";
import { executiveRoomView, ProjectAndChiefScreenView } from "./executive.ts";
import { HostsScreenView, hostDisplayName, liveScreen } from "./hosts.ts";
import { PairScreenView, WelcomeScreenView } from "./onboarding.ts";
import { renderB1Placeholder } from "./placeholder.ts";
import { ProjectsIndexView, projectLifecycleMenuItems } from "./projects.ts";
import { SettingsScreenView } from "./settings.ts";
import { composerMentions, ThreadScreenView } from "./thread.ts";
import { manageState } from "./thread-manage.ts";
import type {
	AppWorkspaceData,
	HostScreensView,
	HostScreenTarget,
	ResolvedWorkspaceScreen,
	WorkspaceViewCallbacks,
} from "./types.ts";
import { roomDock } from "./viewer.ts";
import { openingRoom } from "./way-back.ts";

const OVERLAY_SCREENS: ReadonlySet<string> = new Set(["needs-you", "chats", "archive"]);

export const screenOverlays = <Msg>(
	h: Html.H<Msg>,
	options: {
		readonly screen: ResolvedWorkspaceScreen;
		readonly data: AppWorkspaceData;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
		readonly roomExtrasRenderer?: RoomExtrasRenderer | undefined;
	},
) =>
	options.data.project.roomBinding && OVERLAY_SCREENS.has(options.screen.kind)
		? frontstageOverlays(h, options.data.project, options.callbacks, options.roomExtrasRenderer)
		: null;

export function renderActiveWorkspaceScreen<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly screen: ResolvedWorkspaceScreen;
		readonly data: AppWorkspaceData;
		readonly theme: ThemeMode;
		readonly hydrated: boolean;
		readonly isCompact?: boolean;
		readonly returnHref?: string | undefined;
		readonly viewerHostId?: string;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
		readonly instrumentation?: RowRenderInstrumentation;
		readonly hostScreensRenderer?: HostScreensView | undefined;
		readonly roomExtrasRenderer?: RoomExtrasRenderer | undefined;
	},
) {
	const project = options.data.project;
	const bound = project.roomBinding;
	const roomMenuExtras = () =>
		bound
			? [
					h.button
						.attrs({
							type: "button",
							"data-slot": "room-sources-link",
							"data-menu-item": "true",
							popovertarget: "thread-action-menu",
							popovertargetaction: "hide",
						})
						.on("click", () =>
							options.callbacks.onNavigate(`/p/${encodeURIComponent(bound.scope)}/sources`),
						)
						.children(renderIcon(h, "radio", { size: 15 }), h.span.children("Sources")),
					h.button
						.attrs({
							type: "button",
							"data-slot": "menu-action-item",
							"data-room-action": "open-memories",
							popovertarget: "thread-action-menu",
							popovertargetaction: "hide",
						})
						.children(renderIcon(h, "bookmark", { size: 15 }), h.span.children("Saved memories")),
					...projectLifecycleMenuItems(h, bound.scope, project.projectStatus),
					h.button
						.attrs({
							type: "button",
							"data-slot": "menu-action-item",
							"data-room-action": "open-setup",
							popovertarget: "thread-action-menu",
							popovertargetaction: "hide",
						})
						.children(renderIcon(h, "folder", { size: 15 }), h.span.children("New project")),
				]
			: [];
	const roomIntro = bound?.scope.startsWith("acct_")
		? {
				title: "Your Chief of staff",
				description:
					"Tell your Chief what you need in your own words. It answers here, starts projects and missions for bigger work, and brings the decisions, questions and approvals that need you to this room. Type / for commands.",
			}
		: {
				title: "Your project room",
				description:
					"Ask the project manager for anything about this project. Missions, briefings and decisions for it appear here. Type / for commands.",
			};
	const roomBannerContent = () => {
		const inline = frontstageInlineContent(h, project, options.callbacks);
		const roomView = executiveRoomView(
			h,
			project.room,
			project.decisionLink,
			bound
				? (id) => options.callbacks.onInbox({ kind: "beside", id: `decision:${bound.scope}/${id}` })
				: undefined,
		);
		const briefings = unreadBriefings(h, project.reports, project.readBriefings);
		const briefingErr = project.briefingError
			? h.p
					.attrs({ role: "status", "data-slot": "room-status-pill" })
					.children(project.briefingError)
			: null;
		if (!inline && !roomView && !briefings && !briefingErr) return null;
		return h.div
			.attr("data-slot", "room-banner-stack")
			.children(inline, roomView, briefingErr, briefings);
	};
	const slot = { data: options.data.inbox, emit: options.callbacks.onInbox };
	const beside = bound ? (besideSlot(h, slot) ?? planSlot(h, slot, options.theme)) : null;
	const roomControls = () => [
		bound?.scope.startsWith("proj_")
			? h.button
					.attrs({
						type: "button",
						"data-slot": "header-icon-button",
						"data-active": slot.data.document ? "true" : "false",
						"aria-expanded": slot.data.document ? "true" : "false",
						"aria-label": "Plan",
						title: "Plan",
					})
					.on("click", () =>
						slot.emit({
							kind: "document",
							id: "show",
							value: slot.data.document ? "" : bound.scope,
						}),
					)
					.children(renderIcon(h, "file", { size: 16 }))
			: null,
		...frontstageHeaderControls(h, project),
	];
	const overlays = bound
		? frontstageOverlays(h, project, options.callbacks, options.roomExtrasRenderer)
		: null;
	if (
		bound &&
		(((options.screen.kind === "today" || options.screen.kind === "chief") &&
			bound.scope.startsWith("acct_")) ||
			(options.screen.kind === "projects" &&
				options.screen.projectId === bound.scope &&
				options.screen.tab !== "sources"))
	) {
		const thread = options.data.threads[bound.thread];
		if (thread) {
			const headerTitle =
				options.screen.kind === "today" || options.screen.kind === "chief"
					? "Chief of staff"
					: project.projectName?.trim() ||
						(thread.title.trim() && !thread.title.startsWith("thr_")
							? thread.title
							: "Project room");
			return h.section
				.attrs({ "data-slot": "frontstage-room", "data-beside": beside ? "true" : "false" })
				.children(
					ThreadScreenView(h, {
						scopeKey: options.data.scopeKey,
						threadId: bound.thread,
						whiteboardAvailable: options.data.whiteboardAvailable,
						hostId: thread.hostId,
						hostName: hostDisplayName(options.data, thread.hostId),
						headerTitle,
						returnHref: options.returnHref,
						replySpeed: options.data.replySpeed,
						headerActions: roomControls(),
						menuExtras: roomMenuExtras(),
						room: true,
						intro: roomIntro,
						bannerContent: roomBannerContent(),
						thread,
						mentions: composerMentions(options.data, thread.hostId),
						theme: options.theme,
						hydrated: options.hydrated,
						callbacks: options.callbacks,
					}),
					roomDock(h, thread, options.theme, options.callbacks),
					beside,
					overlays,
				);
		}
	}
	switch (options.screen.kind) {
		case "thread": {
			const hostId =
				options.screen.hostId ??
				options.data.threads[options.screen.threadId]?.hostId ??
				options.data.settings.hostId;
			const isBoundThread = bound?.thread === options.screen.threadId;
			const inlineBanner =
				!isBoundThread && options.screen.threadId === options.data.activeThreadId
					? (() => {
							const inline = frontstageInlineContent(h, project, options.callbacks);
							return inline
								? h.div.attr("data-slot", "room-banner-stack").children(inline)
								: undefined;
						})()
					: undefined;
			const screen = ThreadScreenView(h, {
				scopeKey: options.data.scopeKey,
				threadId: options.screen.threadId,
				whiteboardAvailable: options.data.whiteboardAvailable,
				hostId,
				hostName: hostDisplayName(options.data, hostId),
				returnHref: options.returnHref,
				replySpeed: options.data.replySpeed,
				...(isBoundThread
					? {
							headerTitle: bound.scope.startsWith("acct_")
								? "Chief of staff"
								: project.projectName?.trim() || "Project room",
							headerActions: roomControls(),
							menuExtras: roomMenuExtras(),
							room: true,
							intro: roomIntro,
							bannerContent: roomBannerContent(),
						}
					: inlineBanner
						? { bannerContent: inlineBanner }
						: {}),
				...(options.data.threads[options.screen.threadId] !== undefined
					? { thread: options.data.threads[options.screen.threadId] }
					: {}),
				...(!isBoundThread
					? {
							manage: manageState(options.data, options.screen.threadId),
							...threadAgentControls(h, options.data, options.screen.threadId, options.callbacks),
						}
					: {}),
				mentions: composerMentions(options.data, hostId),
				theme: options.theme,
				hydrated: options.hydrated,
				...(options.viewerHostId !== undefined ? { viewerHostId: options.viewerHostId } : {}),
				callbacks: options.callbacks,
				...(options.instrumentation !== undefined
					? { instrumentation: options.instrumentation }
					: {}),
			});
			const board = boardSlot(h, options.screen.threadId, {
				data: options.data.inbox,
				emit: options.callbacks.onInbox,
			});
			if (board)
				return h.div
					.attrs({ "data-slot": "frontstage-room", "data-beside": "true", "data-board": "true" })
					.children(screen, board, overlays);
			return isBoundThread
				? h.div
						.attrs({ "data-slot": "frontstage-room", "data-beside": beside ? "true" : "false" })
						.children(
							screen,
							roomDock(
								h,
								options.data.threads[options.screen.threadId],
								options.theme,
								options.callbacks,
							),
							beside,
							overlays,
						)
				: overlays
					? h.div.attr("data-slot", "screen-with-overlays").children(screen, overlays)
					: screen;
		}
		case "needs-you":
			return inboxSlot(h, {
				data: options.data.inbox,
				hydrated: options.hydrated,
				emit: options.callbacks.onInbox,
				onNavigate: options.callbacks.onNavigate,
			});
		case "chats":
		case "today":
		case "archive": {
			const archived = options.screen.kind === "archive";
			return DirectoryListView(h, {
				directory: options.data.directory,
				reachByHost: options.data.reachByHost,
				order: options.data.directoryOrder,
				archived,
				heading: archived
					? "Archived threads"
					: options.screen.kind === "chats"
						? "Chats"
						: "Today",
				...(archived ? {} : { onNew: options.callbacks.onNavigate("/new") }),
				...(options.screen.kind === "chats"
					? {
							search: {
								query: options.data.directoryQuery ?? "",
								onQuery: options.callbacks.onDirectorySearch,
								onArchived: options.callbacks.onNavigate("/archive"),
							},
						}
					: {}),
				nowMs: options.data.nowMs,
				activeThreadId: options.data.activeThreadId,
				selectedThreadIds: options.data.selectedThreadIds,
				hydrated: options.hydrated,
				onSelectRow: options.callbacks.onSelectDirectoryRow,
				onNavigateThread: (id) => options.callbacks.onNavigate(`/t/${encodeURIComponent(id)}`),
				onBulkArchive: options.callbacks.onBulkArchive,
				onUndoArchive: options.callbacks.onUndoArchive,
				undoAvailable: options.data.undoAvailable,
			});
		}
		case "projects":
			if (!options.hydrated) return renderB1Placeholder(h, "projects", options.screen.projectId);
			if (options.screen.projectId !== undefined && options.screen.tab === "sources")
				return liveScreen(
					h,
					{ kind: "sources", projectId: options.screen.projectId },
					options.data.settings.live,
					options.hostScreensRenderer,
				);
			if (options.screen.projectId === undefined)
				return ProjectsIndexView(h, {
					data: options.data,
					canCreate: bound?.scope.startsWith("acct_") === true,
					overlays,
				});
			if (options.screen.projectId !== options.data.project.projectId) {
				const other = options.data.directory.projects.get(options.screen.projectId);
				if (bound && (other || project.openingError === undefined))
					return openingRoom(h, {
						title: other?.name ?? "Project",
						problem: project.openingError,
						returnHref: options.returnHref,
						callbacks: options.callbacks,
					});
				if (!other)
					return Empty(h, {
						icon: "folder",
						title: "Project unavailable",
						action: Button(h, {
							variant: "outline",
							children: "View projects",
							onPress: options.callbacks.onNavigate("/projects"),
						}),
					});
				const threads = Array.from(options.data.directory.threads.values()).filter(
					(thread) => thread.projectId === other.projectId,
				);
				return h.section.attr("data-slot", "project-screen").children(
					h.header.attr("data-slot", "staff-room-header").children(h.h1.children(other.name)),
					threads.length
						? threads.map((thread) =>
								Button(h, {
									variant: "ghost",
									icon: "thread",
									children: thread.title ?? "New thread",
									onPress: options.callbacks.onNavigate(
										`/t/${encodeURIComponent(thread.threadId)}`,
									),
								}).key(thread.threadId),
							)
						: Empty(h, { title: "No threads yet", icon: "thread" }),
				);
			}
			return ProjectAndChiefScreenView(h, {
				mode: "project",
				data: options.data.project,
				hydrated: options.hydrated,
				callbacks: options.callbacks,
			});
		case "chief":
			if (bound?.scope.startsWith("proj_"))
				return Empty(h, {
					title: "Account decisions live in the Chief room",
					icon: "thread",
					action: h.button
						.attrs({
							type: "button",
							"data-slot": "room-action-button",
							"data-variant": "primary",
							"data-room-action": "open-chief",
							"data-room-value": "/chief",
						})
						.children("Open Chief room"),
				});
			return ProjectAndChiefScreenView(h, {
				mode: "chief",
				data: options.data.project,
				...(options.screen.shareTitle !== undefined
					? { shareTitle: options.screen.shareTitle }
					: {}),
				...(options.screen.shareText !== undefined ? { shareText: options.screen.shareText } : {}),
				hydrated: options.hydrated,
				callbacks: options.callbacks,
			});
		case "hosts": {
			if (!options.hydrated) {
				return renderB1Placeholder(h, "hosts", options.screen.hostId);
			}
			const target: HostScreenTarget = {
				kind: "hosts",
				...(options.screen.hostId !== undefined ? { hostId: options.screen.hostId } : {}),
			};
			return h.div.attr("data-slot", "hosts-route").children(
				options.hostScreensRenderer?.replaces(target)
					? options.hostScreensRenderer.render(h, target, options.data.settings.live)
					: HostsScreenView(h, {
							hosts: options.data.hosts,
							...(options.screen.hostId !== undefined
								? { activeHostId: options.screen.hostId }
								: {}),
							hydrated: options.hydrated,
							callbacks: options.callbacks,
						}),
			);
		}
		case "spaces":
			return liveScreen(
				h,
				{
					kind: "spaces",
					...(options.screen.slug !== undefined ? { slug: options.screen.slug } : {}),
				},
				options.data.settings.live,
				options.hostScreensRenderer,
			);
		case "pair":
			return PairScreenView(h, {
				pair: options.data.pair,
				hydrated: options.hydrated,
				callbacks: options.callbacks,
			});
		case "welcome":
			return WelcomeScreenView(h, {
				callbacks: options.callbacks,
				settings: options.data.settings,
			});
		case "settings":
			return SettingsScreenView(h, {
				screenId: options.screen.screenId,
				settings: options.data.settings,
				hydrated: options.hydrated,
				callbacks: options.callbacks,
				...(options.hostScreensRenderer !== undefined
					? { hostScreensRenderer: options.hostScreensRenderer }
					: {}),
			});
		case "error":
			return Banner(h, {
				tone: "destructive",
				title: options.screen.code ?? "Error",
				description: options.screen.message ?? "An unexpected error occurred.",
			});
		case "not-found":
			return Empty(h, {
				title: "Page not found",
				description: `Unknown route ${options.screen.pathname}`,
				action: Button(h, {
					variant: "default",
					onPress: options.callbacks.onNavigate("/today"),
					children: "Back to Today",
				}),
			});
	}
}
