export type { RoomExtrasRenderer } from "./frontstage-view.ts";
export { renderActiveWorkspaceScreen, screenOverlays } from "./workspace-views/active-screen.ts";
export { DirectoryListView } from "./workspace-views/directory.ts";
export { hostDisplayName } from "./workspace-views/hosts.ts";
export { roomLinkTarget } from "./workspace-views/onboarding.ts";
export {
	hostScreenTarget,
	resolveSettingsScreenId,
	resolveWorkspaceRoute,
} from "./workspace-views/routes.ts";
export {
	PROBE_LABELS,
	SettingsScreenView,
} from "./workspace-views/settings.ts";
export { threadScrollerRows } from "./workspace-views/thread-scroller.ts";
export {
	type AppWorkspaceData,
	type DockItem,
	type HostScreensView,
	type HostScreenTarget,
	type ProjectAndChiefViewData,
	type ProjectReportData,
	SETTINGS_TEXT_SIZES,
	type ThemePreference,
	type ThreadActionKind,
	type ThreadViewData,
	type ThreadViewerModel,
	type TranscriptRowAction,
	type WorkspaceViewCallbacks,
} from "./workspace-views/types.ts";
export {
	registerInlineViewerAnchorSink,
	renderDockRegion,
} from "./workspace-views/viewer.ts";
