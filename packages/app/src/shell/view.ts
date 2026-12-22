import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import type { RecentlyClosedTab, TabSearchItem, TabSearchMode } from "@hudson/elements/tab-search";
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
import { SplitSidebarPairRow, SplitThreadPanes } from "@hudson/ui/layout";
import type { SettingsScreenId } from "@hudson/ui-logic";
import {
	isMiddleThirdSplitBand,
	isSplitViewActive,
	orderedSplitPaneSlots,
	type SplitThreadState,
} from "@hudson/ui-logic/layout";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { placeHref } from "../inbox/model.ts";
import { type decisionDockSlot, pickerSlot, planSlot, reviewSlot } from "../inbox/slot.ts";
import { notifyLazyChunkReady } from "../workspace-views/active-screen.ts";
import {
	getSettingsMod,
	renderActiveWorkspaceScreen,
	renderB1Placeholder,
	renderDockRegion,
	resolveSettingsScreenId,
	resolveWorkspaceRoute,
	screenOverlays,
} from "../workspace-views.ts";
import type { InspectorRailTab } from "./inspector-rail.ts";
import { dockConfig } from "./layout-helpers.ts";
import { PaletteFocusMount, paletteDestination } from "./palette.ts";
import { railCompose, railView } from "./rail.ts";
import { type HudsonAppShellProps, SUCCESS_TOAST_TIMEOUT_MS } from "./types.ts";

export interface ShellWorkbenchHooks<Msg> {
	readonly inspectorTab?: InspectorRailTab | undefined;
	readonly onSelectInspectorTab?: ((tab: InspectorRailTab) => Msg) | undefined;
	readonly splitThread?: SplitThreadState | undefined;
	readonly onSplitDropThread?: ((threadId: string, side: "left" | "right") => Msg) | undefined;
	readonly onSelectSplitThread?: ((threadId: string) => Msg) | undefined;
	readonly onCloseSplitSide?: ((side: "left" | "right") => Msg) | undefined;
	readonly onUnsplit?: Msg | undefined;
	readonly onSplitRatioCommit?: ((ratio: number) => Msg) | undefined;
	readonly onSplitDividerKey?: ((key: string) => Msg) | undefined;
	readonly onFocusSplitPane?: ((side: "left" | "right") => Msg) | undefined;
	readonly tabSearch?:
		| {
				readonly open: boolean;
				readonly mode: TabSearchMode;
				readonly query: string;
				readonly selectedIndex: number;
				readonly recentlyClosed: readonly RecentlyClosedTab[];
				readonly files: readonly TabSearchItem[];
				readonly onOpen?: ((mode: TabSearchMode) => Msg) | undefined;
				readonly onQueryChange: (query: string) => Msg;
				readonly onSelectItem: (item: TabSearchItem) => Msg;
				readonly onMoveSelection: (delta: number) => Msg;
				readonly onModeChange?: ((mode: TabSearchMode) => Msg) | undefined;
				readonly onClose: Msg;
		  }
		| undefined;
	readonly decisionDock?: Parameters<typeof decisionDockSlot<Msg>>[1] | undefined;
}

type CompactDockRenderer<Msg> = (
	h: Html.H<Msg>,
	props: HudsonAppShellProps<Msg>,
	mainScreen: ReturnType<typeof resolveWorkspaceRoute>,
) => View.Content<Msg, never>;

const shellMods = new Map<string, unknown>();
const loadShellMod = <T>(k: string, fn: () => Promise<T>): T | undefined => {
	if (!shellMods.has(k)) {
		shellMods.set(k, null);
		void fn().then((m) => {
			shellMods.set(k, m);
			notifyLazyChunkReady();
		});
	}
	return (shellMods.get(k) as T | null) ?? undefined;
};
let compactDockHook: CompactDockRenderer<never> | undefined;
let sortieOverlayHook: ((h: Html.H<never>) => View.Content<never, never>) | undefined;
export function provideCompactDock<Msg>(renderer: CompactDockRenderer<Msg>): void {
	compactDockHook = renderer as CompactDockRenderer<never>;
}
export function provideSortieOverlay<Msg>(
	renderer: ((h: Html.H<Msg>) => View.Content<Msg, never>) | undefined,
): void {
	sortieOverlayHook = renderer as ((h: Html.H<never>) => View.Content<never, never>) | undefined;
}
const loadTabSearch = () => loadShellMod("ts", () => import("@hudson/elements/tab-search"));

type ShellDropEvent =
	| { readonly kind: "tab-search"; readonly mode: TabSearchMode }
	| { readonly kind: "split-drop"; readonly threadId: string; readonly side: "left" | "right" };

const ShellSplitDropMount = Mount.makeStream(
	"HudsonShellSplitDrop",
	{ args: {} },
	(node: HTMLElement) =>
		Stream.callback<ShellDropEvent>((queue) => {
			const a = new AbortController();
			const opt = { signal: a.signal };
			node.ownerDocument.addEventListener(
				"keydown",
				(ev) => {
					if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
					const k = ev.key.toLowerCase();
					const mode =
						ev.shiftKey && k === "a" ? "tabs" : !ev.shiftKey && k === "p" ? "quick-open" : null;
					if (!mode) return;
					ev.preventDefault();
					loadTabSearch();
					Queue.offerUnsafe(queue, { kind: "tab-search", mode });
				},
				opt,
			);
			node.addEventListener(
				"drop",
				(ev) => {
					const threadId = ev.dataTransfer?.getData("application/x-hudson-thread");
					if (!threadId) return;
					const r = node.getBoundingClientRect();
					if (!isMiddleThirdSplitBand(ev.clientY, r.top, r.height)) return;
					ev.preventDefault();
					Queue.offerUnsafe(queue, {
						kind: "split-drop",
						threadId,
						side: ev.clientX - r.left < r.width / 2 ? "left" : "right",
					});
				},
				opt,
			);
			return Effect.addFinalizer(() => Effect.sync(() => a.abort()));
		}),
);

export function HudsonAppShell<Msg>(
	h: Html.H<Msg>,
	props: HudsonAppShellProps<Msg> & { readonly workbench?: ShellWorkbenchHooks<Msg> | undefined },
) {
	const { layout, history, workspace, hydrated, workbench, callbacks: cb } = props;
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
		onSettings: cb.onOpenSettings("general", "sidebar-settings-trigger"),
	});

	const baseScreen = {
		data: workspace,
		theme: props.theme,
		hydrated,
		isCompact,
		callbacks: cb,
	};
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
				...baseScreen,
				screen: mainScreen,
				returnHref: from ? placeHref(from) : undefined,
				...(props.viewerHost ? { viewerHostId: props.viewerHost.hostId } : {}),
				...(props.instrumentation ? { instrumentation: props.instrumentation } : {}),
				...(props.hostScreensRenderer ? { hostScreensRenderer: props.hostScreensRenderer } : {}),
				...(props.roomExtrasRenderer ? { roomExtrasRenderer: props.roomExtrasRenderer } : {}),
				...(workbench?.decisionDock ? { decisionDock: workbench.decisionDock } : {}),
			}),
			screenOverlays(h, {
				screen: mainScreen,
				data: workspace,
				callbacks: cb,
				roomExtrasRenderer: props.roomExtrasRenderer,
			}),
		);

	const loadedRail = showInspectorDocked
		? loadShellMod("rail", () => import("./inspector-rail.ts"))
		: undefined;
	const sessionDetails =
		hydrated && loadedRail
			? loadedRail.renderSessionDetails(h, {
					workspace,
					currentThread,
					frontstage,
					boundScope: bound?.scope,
				})
			: null;
	const onSplitDrag = cb.onSplitDrag;
	const primaryWorkspace =
		workbench?.splitThread && isSplitViewActive(workbench.splitThread)
			? SplitThreadPanes(h, {
					slots: orderedSplitPaneSlots(workbench.splitThread),
					ratio: workbench.splitThread.ratio,
					onRatioCommit: workbench.onSplitRatioCommit,
					onDividerKey: workbench.onSplitDividerKey,
					onFocusPane: workbench.onFocusSplitPane,
					renderPane: (slot) =>
						slot.threadId === currentThreadId
							? mainWorkspaceContent
							: renderActiveWorkspaceScreen(h, {
									...baseScreen,
									screen: { kind: "thread", threadId: slot.threadId, isNew: false },
								}),
				})
			: mainWorkspaceContent;
	const splitDrag = (r: "bottom" | "inspector") =>
		onSplitDrag && ((size: number, container: number) => onSplitDrag(r, size, container));
	const centerWithBottomDock = ResizableSplitPanel(h, {
		role: "bottom",
		config: dockConfig(layout, "bottom", threadScreen !== undefined),
		onPointerResize: splitDrag("bottom"),
		state: showBottomDocked ? props.bottomSplit : { ...props.bottomSplit, collapsed: true },
		onKeyResize: cb.onBottomSplitKey,
		primary: primaryWorkspace,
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
					cb,
					h.p.children(
						currentThread?.activeViewer?.kind === "terminal"
							? "Terminal open in thread"
							: "No active terminal",
					),
				),
			),
	});

	const activePlan = planSlot(h, { data: workspace.inbox, emit: cb.onInbox }, props.theme);
	const inspectorDockContent = renderDockRegion(
		h,
		"inspector",
		currentThread,
		props.theme,
		cb,
		sessionDetails ?? h.div,
	);
	const activeRailTab = workbench?.inspectorTab ?? "plan";
	const planBody = h.div
		.key("rail-panel-plan")
		.attr("data-rail-panel", "plan")
		.children(activePlan, inspectorDockContent);
	const av = currentThread?.activeViewer;
	const railChrome =
		showInspectorDocked && loadedRail
			? loadedRail.renderInspectorRailChrome(h, {
					activeTab: activeRailTab,
					workspace,
					viewer: av,
					onSelectTab: workbench?.onSelectInspectorTab,
				})
			: null;

	const workspaceWithInspector = ResizableSplitPanel(h, {
		role: "inspector",
		config: dockConfig(layout, "inspector", currentThread !== undefined && !threadScreen?.isNew),
		onPointerResize: splitDrag("inspector"),
		state: showInspectorDocked
			? props.inspectorSplit
			: { ...props.inspectorSplit, collapsed: true },
		onKeyResize: cb.onInspectorSplitKey,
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
					.children(
						renderIcon(h, "panel-right", { size: 16 }),
						h.span.children(railChrome?.title ?? "Inspector"),
					),
				railChrome?.tablist ?? null,
				planBody,
				...(railChrome?.extraPanels ?? []),
			),
	});

	const trackPx = props.sidebarState.reservedGridTrackPx;
	const inboxLayout = mainScreen.kind === "needs-you";
	const threadLayout = mainScreen.kind === "thread" || frontstage;
	const compactDock = isCompact ? compactDockHook : undefined;
	const openPanel = history.current.state.selectedPanel;
	const st = workbench?.splitThread;
	const hasDialog =
		showDesktopSettingsModal ||
		props.paletteState.open ||
		Boolean(workbench?.tabSearch?.open) ||
		Boolean(workspace.review || workspace.picker);

	const inboxForward =
		(kind: "review" | "agents") =>
		({ name, value }: { readonly name: string; readonly value?: string | undefined }) =>
			cb.onInbox({ kind, id: name, ...(value === undefined ? {} : { value }) });
	const signIn = workspace.openAiSignIn;
	const signInPending = signIn?.status === "pending";
	const signInBanner = signIn
		? h.div
				.key("openai-signin-banner")
				.attr("data-slot", "openai-signin-banner")
				.children(
					Banner(h, {
						tone: signIn.status === "failed" ? "destructive" : "info",
						title: signInPending
							? "Finish signing in with OpenAI in your browser"
							: "Connect your ChatGPT subscription",
						description: signInPending
							? "Hudson continues here automatically once you finish signing in."
							: signIn.status === "failed"
								? (signIn.error ?? "Sign-in did not finish. Try again.")
								: "Hudson runs on your ChatGPT plan. Sign in with OpenAI so your Chief can answer.",
						action: signInPending
							? h.div
									.key("openai-signin-actions")
									.attr("data-slot", "openai-signin-actions")
									.children(
										signIn.authUrl
											? h.a
													.key("openai-signin-link")
													.attrs({
														href: signIn.authUrl,
														target: "_blank",
														rel: "noopener noreferrer",
													})
													.children("Open OpenAI sign-in")
											: null,
										Button(h, { variant: "outline", size: "sm", children: "Cancel" })
											.key("openai-signin-cancel")
											.attrs({ "data-openai-action": "cancel" }),
									)
							: Button(h, { variant: "default", size: "sm", children: "Sign in with OpenAI" })
									.key("openai-signin-submit")
									.attrs({ "data-openai-action": "signin" }),
					}),
				)
		: null;
	return h.div
		.attrs({
			"data-slot": "hudson-app-shell",
			...(threadLayout ? { "data-thread-layout": "" } : {}),
			...(inboxLayout ? { "data-inbox-layout": "" } : {}),
			...(workspace.review ? { "data-review": workspace.review.place.view } : {}),
			...(hasDialog ? { "data-has-dialog": "true" } : {}),
			...(showInspectorDocked ? { "data-inspector-open": "true" } : {}),
			...(showBottomDocked ? { "data-bottom-open": "true" } : {}),
			...(st && isSplitViewActive(st) ? { "data-split-active": "true" } : {}),
			...(compactDock ? { "data-compact-dock": "true" } : {}),
			"data-theme": props.theme,
			"data-width-class": layout.widthClass,
			"data-sidebar-mode": layout.sidebar.mode,
			"data-sidebar-track-px": String(trackPx),
			"data-inspector-placement": layout.inspectorPlacement,
			"data-bottom-placement": layout.bottomPlacement,
			"data-settings-open": history.settingsOpen ? "true" : "false",
			"data-compact-panel-open": history.compactPanelOpen ? "true" : "false",
			"data-hydrated": hydrated ? "true" : "false",
			"data-ssr-mode": hydrated ? "false" : "true",
		})
		.onMount(
			ShellSplitDropMount({}).pipe(
				Mount.map((ev) =>
					ev.kind === "tab-search"
						? (workbench?.tabSearch?.onOpen?.(ev.mode) ?? Component.noop)
						: (workbench?.onSplitDropThread?.(ev.threadId, ev.side) ?? Component.noop),
				),
			),
		)
		.style({
			display: "grid",
			"--text-scale": String(workspace.settings.fontScale),
			"--hudson-sidebar-width": `${trackPx}px`,
			...(threadLayout
				? {
						gridTemplateRows:
							props.deploymentNotice.status === "idle" ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
					}
				: {}),
			gridTemplateColumns: trackPx > 0 ? `${trackPx}px minmax(0, 1fr)` : "minmax(0, 1fr)",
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
											onPress: cb.onConfirmDeploymentReload(),
											children: "Reload",
										})
									: undefined,
							}),
						)
				: null,
			compactDock
				? null
				: Sidebar(h, {
						key: "hudson-shell-sidebar",
						state: props.sidebarState,
						title: "Hudson",
						onOpenChange: cb.onToggleSidebar,
						onResizeKey: cb.onSidebarResizeKey,
						headerAction: railCompose(h, cb.onNavigate("/new")),
						children:
							st &&
							isSplitViewActive(st) &&
							workbench?.onSelectSplitThread &&
							workbench.onCloseSplitSide &&
							workbench.onUnsplit !== undefined
								? h.div.attr("data-slot", "sidebar-split-stack").children(
										SplitSidebarPairRow(h, {
											leftId: st.left ?? "",
											rightId: st.right ?? "",
											leftTitle:
												(st.left ? workspace.directory.threads.get(st.left)?.title : undefined) ??
												"Left",
											rightTitle:
												(st.right ? workspace.directory.threads.get(st.right)?.title : undefined) ??
												"Right",
											focus: st.focus,
											onSelect: workbench.onSelectSplitThread,
											onCloseSide: workbench.onCloseSplitSide,
											onUnsplit: workbench.onUnsplit,
										}),
										sidebarNav,
									)
								: sidebarNav,
					}),
			h.div
				.key("hudson-workspace-column")
				.attr("data-slot", "hudson-workspace-column")
				.children(signInBanner, workspaceWithInspector.key("hudson-workspace-inspector")),
			compactDock ? (compactDock as CompactDockRenderer<Msg>)(h, props, mainScreen) : null,
			// invariant(04-hudson-ui): mount ConnectedViewerHost once at the shell root so iframes and terminals never reparent or reload across route/modal/dock transitions
			ConnectedViewerHost(h, { controller: props.viewerHost, viewers: props.connectedViewers }).key(
				"hudson-connected-viewer-host",
			),
			reviewSlot(
				h,
				hydrated && workspace.review
					? { data: workspace.review, emit: inboxForward("review") }
					: null,
			),
			pickerSlot(
				h,
				hydrated && workspace.picker
					? { data: workspace.picker, emit: inboxForward("agents") }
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
						fallbackFocusSelector: history.settingsTriggerId
							? `#${history.settingsTriggerId}`
							: "#main",
						onOpenChange: (open) => (!open ? cb.onCloseSettings() : (undefined as never)),
						children: h.div.attr("data-slot", "desktop-settings-modal-body").children(
							(() => {
								const settingsMod = hydrated ? getSettingsMod() : undefined;
								return settingsMod
									? settingsMod.SettingsScreenView(h, {
											screenId: settingsScreenId,
											settings: workspace.settings,
											hydrated,
											callbacks: cb,
											...(props.hostScreensRenderer
												? { hostScreensRenderer: props.hostScreensRenderer }
												: {}),
										})
									: renderB1Placeholder(h, "settings", settingsScreenId);
							})(),
						),
					})
				: null,
			layout.inspectorPlacement !== "docked" && history.compactPanelOpen
				? (() => {
						const isInsp = openPanel === "inspector";
						const compactTitle = isInsp
							? (railChrome?.title ?? "Inspector")
							: (openPanel ?? "Panel");
						const compactBody = h.div
							.attrs({ "data-slot": "compact-panel-content", "data-panel": openPanel ?? "" })
							.children(isInsp ? inspectorDockContent : h.p.children(openPanel ?? "Panel"));
						return typeof CSS === "undefined"
							? h.div.attr("id", "compact-panel-drawer").children(compactBody)
							: CompactDrawer(h, {
									key: "compact-panel-drawer",
									id: "compact-panel-drawer",
									open: true,
									inspector: true,
									historyBacked: false,
									title: compactTitle,
									onOpenChange: (open) => (!open ? cb.onCloseCompactPanel() : (undefined as never)),
									children: compactBody,
								});
					})()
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
						onOpenChange: (open) => (!open ? cb.onClosePalette() : (undefined as never)),
						children: h.div
							.attr("data-slot", "command-palette-body")
							.onMount(PaletteFocusMount({}).pipe(Mount.map(() => cb.onClosePalette())))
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
									options: props.paletteState.groups.flatMap((group) =>
										group.items.map((item) => ({
											value: `${item.kind}:${item.id}`,
											label: item.title,
											disabled:
												item.disabledReason !== undefined || paletteDestination(item) === null,
										})),
									),
									onInputChange: cb.onPaletteInput,
									onChange: cb.onPaletteSelect,
								}),
								props.paletteState.pending
									? Badge(h, { variant: "secondary", children: "Searching…" }).key(
											"palette-searching-badge",
										)
									: null,
								(() => {
									const errSources = Object.entries(props.paletteState.sources).flatMap(
										([name, s]) => (s.status === "error" ? [[name, s.message] as const] : []),
									);
									return errSources.length > 0
										? h.div
												.key("palette-source-errors")
												.attr("data-slot", "palette-source-errors")
												.children(
													errSources.map(([name, message]) =>
														h.div.key(name).children(
															h.span.children(message),
															Button(h, {
																variant: "outline",
																size: "sm",
																onPress: cb.onPaletteRetry(name),
																children: `Retry ${name}`,
															}),
														),
													),
												)
										: null;
								})(),
							),
					})
				: null,
			workbench?.tabSearch?.open
				? (loadTabSearch()?.renderWorkspaceTabSearch(h, {
						...workbench.tabSearch,
						directoryOrder: [...workspace.directory.threads.keys()],
						getThread: (id) => workspace.directory.threads.get(id),
						currentThreadId,
						currentTitle: currentThread?.title || "Current",
					}) ?? null)
				: null,
			h.div
				.key("hudson-toaster-region")
				.attrs({ "data-slot": "hudson-toaster-region", "data-f6-landmark": "notifications" })
				.children(
					HudsonToasterWithRelay(h, {
						key: "hudson-shell-toaster",
						limit: 2,
						timeout: SUCCESS_TOAST_TIMEOUT_MS,
						topLayer: false,
						onDismiss: cb.onDismissToast,
					}),
				),
			sortieOverlayHook
				? (sortieOverlayHook as (h: Html.H<Msg>) => View.Content<Msg, never>)(h)
				: null,
		);
}
