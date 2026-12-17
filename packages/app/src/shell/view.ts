import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import {
	Badge,
	Banner,
	Button,
	Combobox,
	CompactDrawer,
	ConnectedViewerHost,
	Dialog,
	HudsonToasterWithRelay,
	ResizableSplitPanel,
	renderIcon,
	Sidebar,
} from "@hudson/ui";
import type { SettingsScreenId } from "@hudson/ui-logic";
import { placeHref } from "../inbox/model.ts";
import { pickerSlot, reviewSlot } from "../inbox/slot.ts";
import {
	hostDisplayName,
	renderActiveWorkspaceScreen,
	renderDockRegion,
	resolveSettingsScreenId,
	resolveWorkspaceRoute,
	SettingsScreenView,
	screenOverlays,
} from "../workspace-views.ts";
import { dockConfig } from "./layout-helpers.ts";
import { PaletteFocusMount, paletteDestination } from "./palette.ts";
import { railCompose, railView } from "./rail.ts";
import { type HudsonAppShellProps, SUCCESS_TOAST_TIMEOUT_MS } from "./types.ts";

export function HudsonAppShell<Msg>(h: Html.H<Msg>, props: HudsonAppShellProps<Msg>) {
	const { layout, history, workspace, hydrated } = props;
	const isCompact = layout.widthClass === "compact";
	const activeScreen = resolveWorkspaceRoute(history.current.parsed);
	const backgroundScreen = resolveWorkspaceRoute(history.background.parsed);
	const showDesktopSettingsModal = history.settingsOpen && !isCompact;
	const mainScreen = showDesktopSettingsModal ? backgroundScreen : activeScreen;
	const settingsScreenId: SettingsScreenId =
		activeScreen.kind === "settings"
			? activeScreen.screenId
			: resolveSettingsScreenId(history.current.parsed.pathname);

	const { from } = (showDesktopSettingsModal ? history.background : history.current).parsed
		.rawSearch;
	const threadScreen = mainScreen.kind === "thread" ? mainScreen : undefined;
	const bound = workspace.project.roomBinding;
	const frontstage =
		bound !== undefined &&
		(((mainScreen.kind === "today" || mainScreen.kind === "chief") &&
			bound.scope.startsWith("acct_")) ||
			(mainScreen.kind === "projects" &&
				mainScreen.projectId === bound.scope &&
				mainScreen.tab !== "sources"));
	const currentThreadId = threadScreen?.threadId ?? (frontstage ? bound.thread : undefined);
	const currentThread =
		hydrated && currentThreadId !== undefined ? workspace.threads[currentThreadId] : undefined;
	const showInspectorDocked =
		currentThread !== undefined &&
		!threadScreen?.isNew &&
		layout.inspectorPlacement === "docked" &&
		!props.inspectorSplit.collapsed;
	const showBottomDocked =
		threadScreen !== undefined &&
		layout.bottomPlacement === "docked" &&
		!props.bottomSplit.collapsed;
	const sidebarNav = railView(h, {
		props,
		screen: mainScreen,
		onSettings: props.callbacks.onOpenSettings("general", "sidebar-settings-trigger"),
	});

	const mainWorkspaceContent = h.main
		.attrs({
			id: "main",
			tabindex: "-1",
			"data-slot": "hudson-main",
			"data-f6-landmark": "main",
			"data-route-kind": mainScreen.kind,
			"data-route-pathname": showDesktopSettingsModal
				? history.background.parsed.pathname
				: history.current.parsed.pathname,
		})
		.children(
			renderActiveWorkspaceScreen(h, {
				screen: mainScreen,
				data: workspace,
				theme: props.theme,
				hydrated,
				isCompact,
				returnHref: from ? placeHref(from) : undefined,
				...(props.viewerHost !== undefined ? { viewerHostId: props.viewerHost.hostId } : {}),
				callbacks: props.callbacks,
				...(props.instrumentation !== undefined ? { instrumentation: props.instrumentation } : {}),
				...(props.hostScreensRenderer !== undefined
					? { hostScreensRenderer: props.hostScreensRenderer }
					: {}),
				...(props.roomExtrasRenderer !== undefined
					? { roomExtrasRenderer: props.roomExtrasRenderer }
					: {}),
			}),
			screenOverlays(h, {
				screen: mainScreen,
				data: workspace,
				callbacks: props.callbacks,
				roomExtrasRenderer: props.roomExtrasRenderer,
			}),
		);

	const environmentId = currentThread?.hostId ?? workspace.settings.hostId;
	const environmentName = hostDisplayName(workspace, environmentId);
	const sessionDetails = !hydrated
		? null
		: h.div
				.attr("data-slot", "session-details")
				.children(
					h.details
						.attr("open", "")
						.children(
							h.summary.children("Environment"),
							h.div.children(renderIcon(h, "host"), environmentName),
						),
					currentThread
						? h.details
								.attr("open", "")
								.children(
									h.summary.children("Session"),
									h.div.children(
										renderIcon(h, "thread"),
										frontstage && bound.scope.startsWith("acct_")
											? "Chief of staff"
											: currentThread.title.trim() && !currentThread.title.startsWith("thr_")
												? currentThread.title
												: "Conversation",
									),
									h.div.children(
										renderIcon(h, "clock"),
										currentThread.running ? "Running" : "Idle",
									),
								)
						: null,
				);
	const onSplitDrag = props.callbacks.onSplitDrag;
	const centerWithBottomDock = ResizableSplitPanel(h, {
		role: "bottom",
		config: dockConfig(layout, "bottom", threadScreen !== undefined),
		onPointerResize: onSplitDrag && ((size, container) => onSplitDrag("bottom", size, container)),
		state: showBottomDocked ? props.bottomSplit : { ...props.bottomSplit, collapsed: true },
		onKeyResize: props.callbacks.onBottomSplitKey,
		primary: mainWorkspaceContent,
		secondary: h.aside
			.attrs({
				tabindex: "-1",
				"data-slot": "bottom-dock",
				"data-f6-landmark": "bottom",
				"aria-label": "Bottom panel",
			})
			.children(
				h.div
					.attr("data-slot", "bottom-dock-header")
					.children(renderIcon(h, "panel-bottom", { size: 14 }), h.span.children("Output")),
				renderDockRegion(
					h,
					"bottom",
					currentThread,
					props.theme,
					props.callbacks,
					h.p.children(
						currentThread?.activeViewer?.kind === "terminal"
							? "Terminal open in thread"
							: "No active terminal",
					),
				),
			),
	});

	const workspaceWithInspector = ResizableSplitPanel(h, {
		role: "inspector",
		config: dockConfig(layout, "inspector", currentThread !== undefined && !threadScreen?.isNew),
		onPointerResize:
			onSplitDrag && ((size, container) => onSplitDrag("inspector", size, container)),
		state: showInspectorDocked
			? props.inspectorSplit
			: { ...props.inspectorSplit, collapsed: true },
		onKeyResize: props.callbacks.onInspectorSplitKey,
		primary: centerWithBottomDock,
		secondary: h.aside
			.attrs({
				tabindex: "-1",
				"data-slot": "inspector-dock",
				"data-f6-landmark": "inspector",
				"aria-label": "Inspector panel",
			})
			.children(
				h.div
					.attr("data-slot", "inspector-dock-header")
					.children(renderIcon(h, "panel-right", { size: 16 }), h.span.children("Session details")),
				renderDockRegion(
					h,
					"inspector",
					currentThread,
					props.theme,
					props.callbacks,
					sessionDetails ?? h.div,
				),
			),
	});

	const paletteOptions = props.paletteState.groups.flatMap((group) =>
		group.items.map((item) => ({
			value: `${item.kind}:${item.id}`,
			label: item.title,
			disabled: item.disabledReason !== undefined || paletteDestination(item) === null,
		})),
	);

	const failedPaletteSources = Object.entries(props.paletteState.sources).filter(
		([, status]) => status.status === "error",
	);

	const reservedSidebarPx = props.sidebarState.reservedGridTrackPx;
	const inboxLayout = mainScreen.kind === "needs-you";
	const threadLayout = mainScreen.kind === "thread" || frontstage;

	return h.div
		.attrs({
			"data-slot": "hudson-app-shell",
			...(threadLayout ? { "data-thread-layout": "" } : {}),
			...(inboxLayout ? { "data-inbox-layout": "" } : {}),
			...(workspace.review !== null ? { "data-review": workspace.review.place.view } : {}),
			"data-theme": props.theme,
			"data-width-class": layout.widthClass,
			"data-sidebar-mode": layout.sidebar.mode,
			"data-sidebar-track-px": String(reservedSidebarPx),
			"data-inspector-placement": layout.inspectorPlacement,
			"data-bottom-placement": layout.bottomPlacement,
			"data-settings-open": history.settingsOpen ? "true" : "false",
			"data-compact-panel-open": history.compactPanelOpen ? "true" : "false",
			"data-hydrated": hydrated ? "true" : "false",
			"data-ssr-mode": hydrated ? "false" : "true",
		})
		.style({
			display: "grid",
			"--text-scale": String(workspace.settings.fontScale),
			"--hudson-sidebar-width": `${reservedSidebarPx}px`,
			...(threadLayout
				? {
						gridTemplateRows:
							props.deploymentNotice.status === "idle" ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
					}
				: {}),
			gridTemplateColumns:
				reservedSidebarPx > 0 ? `${reservedSidebarPx}px minmax(0, 1fr)` : "minmax(0, 1fr)",
		})
		.children(
			props.deploymentNotice.status !== "idle"
				? h.div
						.key("deployment-notice-host")
						.attr("data-slot", "deployment-notice-host")
						.children(
							Banner(h, {
								tone: props.deploymentNotice.status === "save_failed" ? "destructive" : "info",
								title:
									props.deploymentNotice.message ??
									(props.deploymentNotice.status === "saving"
										? "Saving work before update…"
										: "Update status"),
								description: props.deploymentNotice.error ?? props.deploymentNotice.reason,
								action: props.deploymentNotice.canReload
									? Button(h, {
											variant: "default",
											size: "sm",
											onPress: props.callbacks.onConfirmDeploymentReload(),
											children: "Reload",
										})
									: undefined,
							}),
						)
				: null,
			Sidebar(h, {
				key: "hudson-shell-sidebar",
				state: props.sidebarState,
				title: "Hudson",
				onOpenChange: props.callbacks.onToggleSidebar,
				onResizeKey: props.callbacks.onSidebarResizeKey,
				headerAction: railCompose(h, props.callbacks.onNavigate("/new")),
				children: sidebarNav,
			}),
			h.div
				.key("hudson-workspace-column")
				.attr("data-slot", "hudson-workspace-column")
				.children(
					workspace.openAiSignIn !== undefined
						? h.div
								.key("openai-signin-banner")
								.attr("data-slot", "openai-signin-banner")
								.children(
									Banner(h, {
										tone: workspace.openAiSignIn.status === "failed" ? "destructive" : "info",
										title:
											workspace.openAiSignIn.status === "pending"
												? "Finish signing in with OpenAI in your browser"
												: "Connect your ChatGPT subscription",
										description:
											workspace.openAiSignIn.status === "pending"
												? "Hudson continues here automatically once you finish signing in."
												: workspace.openAiSignIn.status === "failed"
													? (workspace.openAiSignIn.error ?? "Sign-in did not finish. Try again.")
													: "Hudson runs on your ChatGPT plan. Sign in with OpenAI so your Chief can answer.",
										action:
											workspace.openAiSignIn.status === "pending"
												? h.div
														.key("openai-signin-actions")
														.attr("data-slot", "openai-signin-actions")
														.children(
															workspace.openAiSignIn.authUrl
																? h.a
																		.key("openai-signin-link")
																		.attrs({
																			href: workspace.openAiSignIn.authUrl,
																			target: "_blank",
																			rel: "noopener noreferrer",
																		})
																		.children("Open OpenAI sign-in")
																: null,
															Button(h, {
																variant: "outline",
																size: "sm",
																children: "Cancel",
															})
																.key("openai-signin-cancel")
																.attrs({ "data-openai-action": "cancel" }),
														)
												: Button(h, {
														variant: "default",
														size: "sm",
														children: "Sign in with OpenAI",
													})
														.key("openai-signin-submit")
														.attrs({ "data-openai-action": "signin" }),
									}),
								)
						: null,
					workspaceWithInspector.key("hudson-workspace-inspector"),
				),
			// invariant(04-hudson-ui): mount ConnectedViewerHost once at the shell root so iframes and terminals never reparent or reload across route/modal/dock transitions
			ConnectedViewerHost(h, {
				controller: props.viewerHost,
				viewers: props.connectedViewers,
			}).key("hudson-connected-viewer-host"),
			reviewSlot(
				h,
				hydrated && workspace.review !== null
					? {
							data: workspace.review,
							emit: ({ name, value }) =>
								props.callbacks.onInbox({
									kind: "review",
									id: name,
									...(value === undefined ? {} : { value }),
								}),
						}
					: null,
			),
			pickerSlot(
				h,
				hydrated && workspace.picker !== null
					? {
							data: workspace.picker,
							emit: ({ name, value }) =>
								props.callbacks.onInbox({
									kind: "agents",
									id: name,
									...(value === undefined ? {} : { value }),
								}),
						}
					: null,
			),
			showDesktopSettingsModal
				? Dialog(h, {
						key: "desktop-settings-modal",
						id: "desktop-settings-modal",
						open: true,
						modal: true,
						topLayer: false,
						title: "Settings",
						fallbackFocusSelector:
							history.settingsTriggerId !== null ? `#${history.settingsTriggerId}` : "#main",
						onOpenChange: (open) =>
							!open ? props.callbacks.onCloseSettings() : (undefined as never),
						children: h.div.attr("data-slot", "desktop-settings-modal-body").children(
							SettingsScreenView(h, {
								screenId: settingsScreenId,
								settings: workspace.settings,
								hydrated,
								callbacks: props.callbacks,
								...(props.hostScreensRenderer !== undefined
									? { hostScreensRenderer: props.hostScreensRenderer }
									: {}),
							}),
						),
					})
				: null,
			layout.inspectorPlacement !== "docked" && history.compactPanelOpen
				? CompactDrawer(h, {
						key: "compact-panel-drawer",
						id: "compact-panel-drawer",
						open: true,
						inspector: true,
						historyBacked: false,
						title:
							history.current.state.selectedPanel === "inspector"
								? "Session details"
								: (history.current.state.selectedPanel ?? "Panel"),
						onOpenChange: (open) =>
							!open ? props.callbacks.onCloseCompactPanel() : (undefined as never),
						children: h.div
							.attrs({
								"data-slot": "compact-panel-content",
								"data-panel": history.current.state.selectedPanel ?? "",
							})
							.children(
								history.current.state.selectedPanel === "inspector"
									? sessionDetails
									: h.p.children(history.current.state.selectedPanel ?? "Panel"),
							),
					})
				: null,
			props.paletteState.open
				? Dialog(h, {
						key: "hudson-command-palette",
						id: "hudson-command-palette",
						open: true,
						modal: true,
						topLayer: false,
						title: "Search Hudson",
						fallbackFocusSelector:
							props.sidebarState.mode === "overlay"
								? '[data-slot="sidebar-rail"] button'
								: props.sidebarState.mode === "compact-sheet"
									? '[data-slot="sheet-trigger"][aria-label="Open directory"]'
									: "#main",
						onOpenChange: (open) =>
							!open ? props.callbacks.onClosePalette() : (undefined as never),
						children: h.div
							.attr("data-slot", "command-palette-body")
							.onMount(
								PaletteFocusMount({}).pipe(Mount.map(() => props.callbacks.onClosePalette())),
							)
							.children(
								Combobox(h, {
									key: "hudson-palette-combobox",
									open: true,
									inline: true,
									value: null,
									inputValue: props.paletteState.input,
									label: "Search commands and threads",
									placeholder: "Type > for commands or search…",
									emptyText: props.paletteState.input.trim()
										? "No matches"
										: "Start typing to search",
									options: paletteOptions,
									onInputChange: props.callbacks.onPaletteInput,
									onChange: props.callbacks.onPaletteSelect,
								}),
								props.paletteState.pending
									? Badge(h, { variant: "secondary", children: "Searching…" }).key(
											"palette-searching-badge",
										)
									: null,
								failedPaletteSources.length > 0
									? h.div
											.key("palette-source-errors")
											.attr("data-slot", "palette-source-errors")
											.children(
												failedPaletteSources.map(([name, status]) =>
													h.div.key(name).children(
														h.span.children(status.status === "error" ? status.message : ""),
														Button(h, {
															variant: "outline",
															size: "sm",
															onPress: props.callbacks.onPaletteRetry(name),
															children: `Retry ${name}`,
														}),
													),
												),
											)
									: null,
							),
					})
				: null,
			h.div
				.key("hudson-toaster-region")
				.attrs({
					"data-slot": "hudson-toaster-region",
					"data-f6-landmark": "notifications",
				})
				.children(
					HudsonToasterWithRelay(h, {
						key: "hudson-shell-toaster",
						limit: 2,
						timeout: SUCCESS_TOAST_TIMEOUT_MS,
						topLayer: false,
						onDismiss: props.callbacks.onDismissToast,
					}),
				),
		);
}
