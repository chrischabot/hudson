import type {
	AccountScopeKey,
	ClientPersistenceService,
	DurableOutboxService,
	HostQueryCallFn,
	NotificationSink,
	OutboxWirePort,
	ThreadLeasePolicy,
	TranscriptEntry,
} from "@hudson/client";
import type {
	AccountHaltDevice,
	AccountHaltReceipt,
	AccountMailPort,
} from "@hudson/client/account-halt";
import type {
	ComposerWhenBusy,
	McpAppController,
	TerminalViewerController,
} from "@hudson/elements";
import type { RecentlyClosedTab, TabSearchItem, TabSearchMode } from "@hudson/elements/tab-search";
import type {
	DeploymentNoticeState,
	PlatformLayerServices,
	ViewportPlatformService,
} from "@hudson/platform";
import type { TranscriptRow } from "@hudson/shared/conversation";
import type {
	ConnectedViewerHostController,
	SidebarState,
	SplitPanelState,
	ThemeMode,
	ToastService,
	ViewerBounds,
	ViewerPlacement,
} from "@hudson/ui";
import type {
	CommandPaletteEngineService,
	CommandPaletteState,
	CommandRegistry,
	DurableIntentCommitResult,
	DurableReceiptCoordinatorService,
	FirstThreadSubmitInput,
	ForegroundNavDecision,
	HostHistoryAdapterService,
	HostHistorySnapshot,
	HostViewportFacts,
	KeyPlatform,
	ModalReceiptProjection,
	OverlayStackPolicyService,
	PaletteAsyncSource,
	PaletteItem,
	PanelDockStoreService,
	PanelRegion,
	QuestionnaireState,
	SettingsCloseOutcome,
	SettingsScreenId,
	ShellLayoutPolicyService,
	ShellLayoutSnapshot,
	SplitThreadState,
	TrackedForegroundSubmission,
} from "@hudson/ui-logic";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as PubSub from "effect/PubSub";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Stream from "effect/Stream";
import type { RoomExtrasRenderer } from "../frontstage-view.ts";
import type { DecisionDockState } from "../inbox/decision-dock.ts";
import type { InboxEvent } from "../inbox/model.ts";
import type {
	AppPersistenceMode,
	ClientBootGateService,
	HudsonAppServiceMap,
	LiveTailState,
	LiveThreadProjection,
	LiveThreadProjectionSnapshot,
	RowRenderInstrumentation,
} from "../runtime.ts";
import type { DeliverableChip } from "../workspace-views/directory.ts";
import type {
	AppWorkspaceData,
	HostScreensView,
	ThreadActionKind,
	TranscriptRowAction,
	WorkspaceViewCallbacks,
} from "../workspace-views.ts";
import type { InspectorRailTab } from "./inspector-rail.ts";

export const PLACEMENT_UNDO_BAR_DURATION_MS = 8_000 as const;

export interface PlacementUndoItem {
	readonly undoToken: string;
	readonly threadId: string;
	readonly title: string;
	readonly target: "active" | "backlog" | "retired";
	readonly previousPlacement: "active" | "backlog" | "retired";
	readonly createdAtMs: number;
	readonly expiresAtMs: number;
}

export interface PlacementUndoBarProps<Msg> {
	readonly items: readonly PlacementUndoItem[];
	readonly expanded?: boolean | undefined;
	readonly onUndo: (undoToken: string) => Msg;
	readonly onUndoAll?: (() => Msg) | undefined;
	readonly onDismiss: (undoToken?: string) => Msg;
	readonly onExpire: () => Msg;
	readonly onToggleExpand?: (() => Msg) | undefined;
}

export interface TabSearchState {
	readonly open: boolean;
	readonly mode: TabSearchMode;
	readonly query: string;
	readonly selectedIndex: number;
	readonly recentlyClosed: readonly RecentlyClosedTab[];
	readonly files: readonly TabSearchItem[];
}

export const SUCCESS_TOAST_TIMEOUT_MS = 6_006;

export type ShellViewerPlacement = ViewerPlacement | "inline";

export interface ShellConnectedViewerDescriptor {
	readonly id: string;
	readonly kind: "iframe" | "terminal" | "diff" | "pdf" | "custom";
	readonly title: string;
	readonly placement: ViewerPlacement;
	readonly shellPlacement?: ShellViewerPlacement | undefined;
	readonly bounds?: ViewerBounds | undefined;
}

export interface HudsonAppShellProps<Msg> {
	readonly layout: ShellLayoutSnapshot;
	readonly sidebarState: SidebarState;
	readonly inspectorSplit: SplitPanelState;
	readonly bottomSplit: SplitPanelState;
	readonly history: HostHistorySnapshot;
	readonly workspace: AppWorkspaceData;
	readonly theme: ThemeMode;
	readonly hydrated: boolean;
	readonly paletteState: CommandPaletteState;
	readonly deploymentNotice: DeploymentNoticeState;
	readonly viewerHost?: ConnectedViewerHostController | undefined;
	readonly connectedViewers: readonly ShellConnectedViewerDescriptor[];
	readonly instrumentation?: RowRenderInstrumentation | undefined;
	readonly hostScreensRenderer?: HostScreensView | undefined;
	readonly roomExtrasRenderer?: RoomExtrasRenderer | undefined;
	readonly placementUndo?: PlacementUndoBarProps<Msg> | undefined;
	readonly deliverablesByThread?: ReadonlyMap<string, readonly DeliverableChip[]> | undefined;
	readonly onOpenDeliverable?: ((chip: DeliverableChip, threadId: string) => Msg) | undefined;
	readonly callbacks: WorkspaceViewCallbacks<Msg> & {
		readonly onToggleSidebar: (open: boolean) => Msg;
		readonly onSidebarResizeKey: (key: string) => Msg;
		readonly onSplitDrag?: (region: PanelRegion, size: number, container: number) => Msg;
		readonly onInspectorSplitKey: (key: string) => Msg;
		readonly onBottomSplitKey: (key: string) => Msg;
		readonly onCloseSettings: () => Msg;
		readonly onCloseCompactPanel: () => Msg;
		readonly onOpenPalette: () => Msg;
		readonly onClosePalette: () => Msg;
		readonly onPaletteInput: (input: string) => Msg;
		readonly onPaletteSelect: (value: string | null) => Msg;
		readonly onPaletteRetry: (sourceName: string) => Msg;
		readonly onConfirmDeploymentReload: () => Msg;
		readonly onDismissToast: (id: string) => Msg;
	};
}

interface ToolSecretPort {
	readonly setToolSecret: (
		hostId: string,
		name: string,
		secretBytes: Uint8Array,
	) => Effect.Effect<{ readonly handle: string }, unknown>;
}

export interface CreateHudsonAppControllerOptions {
	readonly toolSecretPort?: ToolSecretPort;
	readonly accountMail?: {
		readonly device: AccountHaltDevice;
		readonly mail: AccountMailPort;
	};
	readonly roomBinding?: { readonly thread: string; readonly scope: string };
	readonly outboxWire?: OutboxWirePort;
	readonly confirmObjective?: (thread: string, text: string) => string | null | undefined;
	readonly onDecisionSave?: (attempt: string, receipt: string | null | undefined) => void;
	readonly captureDecision?: (
		thread: string,
		text: string,
	) =>
		| {
				readonly displayed: readonly {
					readonly id: string;
					readonly version: number;
					readonly digest: string;
				}[];
		  }
		| undefined;
	readonly scope?: AccountScopeKey;
	readonly windowId?: string;
	readonly syncBrowserHistory?: boolean;
	readonly initialHref?: string;
	readonly enrolled?: boolean;
	readonly ssrMode?: boolean;
	readonly theme?: ThemeMode;
	readonly keyPlatform?: KeyPlatform;
	readonly desktopSettingsModal?: boolean;
	readonly viewportFacts?: HostViewportFacts;
	readonly viewportPlatform?: ViewportPlatformService;
	readonly sidebarOpen?: boolean;
	readonly sidebarPreferredWidthPx?: number;
	readonly workspace?: Partial<Omit<AppWorkspaceData, "settings" | "project">> & {
		readonly settings?: Partial<AppWorkspaceData["settings"]>;
		readonly project?: Partial<AppWorkspaceData["project"]>;
	};
	readonly threadProjections?: Readonly<
		Record<string, LiveThreadProjection | Stream.Stream<LiveThreadProjectionSnapshot>>
	>;
	readonly paletteStaticItems?: readonly PaletteItem[];
	readonly paletteSources?: readonly PaletteAsyncSource[];
	readonly persistence?: ClientPersistenceService;
	readonly persistenceMode?: AppPersistenceMode;
	readonly indexedDbName?: string;
	readonly indexedDB?: IDBFactory;
	readonly atomRegistry?: AtomRegistry.AtomRegistry;
	readonly rootDocument?: Document;
	readonly instrumentation?: RowRenderInstrumentation;
	readonly hostQueryCall?: HostQueryCallFn;
	readonly notificationSink?: NotificationSink;
	readonly leasePolicy?: ThreadLeasePolicy;
	readonly platformLayer?: Layer.Layer<PlatformLayerServices>;
	readonly hostScreensRenderer?: HostScreensView;
	readonly roomExtrasRenderer?: RoomExtrasRenderer;
}

export type ScrollerChange =
	| {
			readonly kind: "geometry";
			readonly width: number;
			readonly height: number;
			readonly sizes: readonly { readonly key: string; readonly height: number }[];
	  }
	| {
			readonly kind: "interrupt";
			readonly input: "wheel" | "pointerdown" | "touchstart" | "keydown";
			readonly key?: string | undefined;
	  }
	| {
			readonly kind: "scroll";
			readonly top: number;
	  }
	| {
			readonly kind: "bottom";
	  };

export interface HudsonAppController {
	readonly controllerId: string;
	readonly scope: AccountScopeKey;
	readonly atomRegistry: AtomRegistry.AtomRegistry;
	readonly persistence: ClientPersistenceService;
	readonly outbox: DurableOutboxService;
	readonly receipts: DurableReceiptCoordinatorService;
	readonly bootGate: ClientBootGateService;
	readonly history: HostHistoryAdapterService;
	readonly shellLayout: ShellLayoutPolicyService;
	readonly panelDock: PanelDockStoreService;
	readonly overlayStack: OverlayStackPolicyService;
	readonly commands: CommandRegistry;
	readonly palette: CommandPaletteEngineService;
	readonly instrumentation: RowRenderInstrumentation;
	readonly viewerHost: ConnectedViewerHostController | undefined;
	readonly services: HudsonAppServiceMap;
	readonly toasterLayer: Layer.Layer<ToastService>;
	readonly getState: () => {
		readonly revision: number;
		readonly hydrated: boolean;
		readonly theme: ThemeMode;
		readonly layout: ShellLayoutSnapshot;
		readonly sidebarState: SidebarState;
		readonly inspectorSplit: SplitPanelState;
		readonly bottomSplit: SplitPanelState;
		readonly history: HostHistorySnapshot;
		readonly workspace: AppWorkspaceData;
		readonly paletteState: CommandPaletteState;
		readonly deploymentNotice: DeploymentNoticeState;
		readonly connectedViewers: readonly ShellConnectedViewerDescriptor[];
		readonly inspectorTab: InspectorRailTab;
		readonly splitThread: SplitThreadState;
		readonly tabSearch: TabSearchState;
		readonly placementUndo: readonly PlacementUndoItem[];
		readonly placementUndoExpanded: boolean;
		readonly deliverablesByThread: ReadonlyMap<string, readonly DeliverableChip[]>;
		readonly decisionDock: DecisionDockState;
	};
	readonly subscribe: (listener: () => void) => () => void;
	readonly updateScroller: (threadId: string, change: ScrollerChange) => void;
	readonly attachBrowserWindow: (win: Window) => () => void;
	readonly hydrateClient: () => Effect.Effect<void>;
	readonly navigate: (
		href: string,
		triggerId?: string | null,
	) => Effect.Effect<HostHistorySnapshot>;
	readonly redirect: (href: string) => Effect.Effect<HostHistorySnapshot>;
	readonly back: () => Effect.Effect<HostHistorySnapshot>;
	readonly forward: () => Effect.Effect<HostHistorySnapshot>;
	readonly openSettings: (
		screenId?: SettingsScreenId | string,
		triggerId?: string | null,
	) => Effect.Effect<HostHistorySnapshot>;
	readonly closeSettings: (
		isTriggerMounted?: (id: string) => boolean,
	) => Effect.Effect<SettingsCloseOutcome>;
	readonly openCompactPanel: (panel: string, item?: string) => Effect.Effect<HostHistorySnapshot>;
	readonly closeCompactPanel: () => Effect.Effect<HostHistorySnapshot>;
	readonly setViewport: (facts: Partial<HostViewportFacts>) => Effect.Effect<ShellLayoutSnapshot>;
	readonly setSidebarOpen: (open: boolean) => Effect.Effect<void>;
	readonly handleSidebarResizeKey: (key: string) => void;
	readonly resizeSplit: (region: PanelRegion, size: number, container: number) => void;
	readonly handleSplitKey: (region: PanelRegion, key: string) => void;
	readonly openCommandPalette: (options?: {
		readonly initialInput?: string;
		readonly originFocusId?: string | null;
	}) => Effect.Effect<CommandPaletteState>;
	readonly closeCommandPalette: (
		isOriginAvailable?: (id: string) => boolean,
	) => Effect.Effect<{ readonly closed: boolean; readonly focusTargetId: string | null }>;
	readonly setPaletteInput: (input: string) => Effect.Effect<CommandPaletteState>;
	readonly retryPaletteSource: (sourceName: string) => Effect.Effect<void>;
	readonly attachMcpApp: (
		controller: McpAppController,
		title: string,
		placement: ShellViewerPlacement,
		bounds?: ViewerBounds,
	) => void;
	readonly attachTerminal: (
		controller: TerminalViewerController,
		title: string,
		placement: ShellViewerPlacement,
		bounds?: ViewerBounds,
	) => void;
	readonly setViewerPlacement: (
		viewerId: string,
		placement: ShellViewerPlacement,
		bounds?: ViewerBounds,
	) => void;
	readonly closeViewer: (viewerId: string) => boolean;
	readonly appendStreamingToken: (
		threadId: string,
		delta: string,
		options?: { readonly rowKey?: string; readonly streaming?: boolean },
	) => LiveTailState;
	readonly clearStreamingTail: (threadId: string) => void;
	readonly invalidateSettledRow: (threadId: string, rowKey: string, nextRow: TranscriptRow) => void;
	readonly reconcileThreadRows: (threadId: string, nextRows: readonly TranscriptRow[]) => void;
	readonly bindThreadProjection: (
		threadId: string,
		source: LiveThreadProjection | Stream.Stream<LiveThreadProjectionSnapshot>,
	) => Effect.Effect<void>;
	readonly ingestThreadEntries: (
		threadId: string,
		entries: readonly TranscriptEntry[],
	) => Effect.Effect<readonly string[]>;
	readonly updateWorkspace: (updater: (prev: AppWorkspaceData) => AppWorkspaceData) => void;
	readonly submitComposer: (
		threadId: string,
		whenBusy: ComposerWhenBusy,
	) => Effect.Effect<DurableIntentCommitResult | null, unknown>;
	readonly saveComposerDraft: (threadId: string, text: string) => Effect.Effect<void>;
	readonly pageThread: (threadId: string, direction: "earlier" | "later") => Effect.Effect<void>;
	readonly runThreadAction: (
		threadId: string,
		action: ThreadActionKind,
		actionOptions?: {
			readonly entryId?: number;
			readonly rowKey?: string;
			readonly confirmed?: boolean;
			readonly restoreFiles?: boolean;
			readonly continueFromHere?: true;
			readonly conversationId?: number;
		},
	) => Effect.Effect<DurableIntentCommitResult | null, unknown>;
	readonly renameThread: (threadId: string, title: string) => Effect.Effect<void, unknown>;
	readonly answerThreadApproval: (
		threadId: string,
		interactionId: string,
		decision: "allow_once" | "deny",
	) => Effect.Effect<void, unknown>;
	readonly confirmThreadAction: (
		threadId: string,
		confirmed: boolean,
	) => Effect.Effect<DurableIntentCommitResult | null, unknown>;
	readonly handleTranscriptAction: (
		threadId: string,
		action: TranscriptRowAction,
	) => Effect.Effect<void, unknown>;
	readonly archiveThreads: (
		threadIds: readonly string[],
		archive: boolean,
	) => Effect.Effect<void, unknown>;
	readonly submitQuestionnaire: (
		state: QuestionnaireState,
		clientIntentId: string,
	) => Effect.Effect<DurableIntentCommitResult, unknown>;
	readonly submitThreadQuestionnaire: (
		interactionId: string,
	) => Effect.Effect<DurableIntentCommitResult | null, unknown>;
	readonly submitFirstThreadDraft: (
		input: FirstThreadSubmitInput,
	) => Effect.Effect<
		{ readonly commit: DurableIntentCommitResult; readonly tracked: TrackedForegroundSubmission },
		unknown
	>;
	readonly resolveFirstThreadOutcome: (
		tracked: TrackedForegroundSubmission,
		requestId: string,
		targetKey: string,
	) => Effect.Effect<ForegroundNavDecision | null, unknown>;
	readonly openPairingLink: (link: string) => Effect.Effect<void>;
	readonly haltHost: (hostId: string) => Effect.Effect<DurableIntentCommitResult, unknown>;
	readonly haltAccount: (set: boolean) => Effect.Effect<readonly AccountHaltReceipt[], unknown>;
	readonly setProductTelemetry: (choice: {
		readonly usage: boolean;
		readonly crashes: boolean;
	}) => Effect.Effect<void, unknown>;
	readonly saveSettingsScreen: (screenId: SettingsScreenId) => Effect.Effect<void, unknown>;
	readonly stageToolSecret: (value: string) => void;
	readonly dispatchWorkbenchAction: (payload: unknown) => void;
	readonly createDebugThread: () => Effect.Effect<string>;
	readonly placeThreadWithUndo: (
		threadId: string,
		target: "active" | "backlog" | "retired",
	) => Effect.Effect<void, unknown>;
	readonly undoThreadPlacement: (undoToken?: string) => Effect.Effect<void, unknown>;
	readonly roomIntents: PubSub.PubSub<RoomIntent>;
	readonly rehydrateReceipts: (
		operationKind: string,
		targetKey: string,
	) => Effect.Effect<readonly ModalReceiptProjection[], unknown>;
	readonly setDeploymentNotice: (notice: DeploymentNoticeState) => void;
	readonly getHostScreensRenderer: () => HostScreensView | undefined;
	readonly setHostScreensRenderer: (renderer: HostScreensView | undefined) => () => void;
	readonly getRoomExtrasRenderer: () => RoomExtrasRenderer | undefined;
	readonly setRoomExtrasRenderer: (renderer: RoomExtrasRenderer | undefined) => () => void;
	readonly getSanitizedHistoryState: () => Readonly<Record<string, unknown>>;
	readonly whenIdle: () => Effect.Effect<void>;
	readonly dispose: () => Effect.Effect<void>;
}

export type RoomIntent =
	| { readonly kind: "memory"; readonly memoryId: string; readonly action: "edit" | "forget" }
	| { readonly kind: "drawer"; readonly open: boolean }
	| { readonly kind: "inbox"; readonly event: InboxEvent };

export interface MountedHudsonApp {
	readonly controller: HudsonAppController;
	readonly mountEl: HTMLElement;
	readonly refresh: () => void;
	readonly dispose: () => Effect.Effect<void>;
}

export interface HudsonAppSsrResult {
	readonly html: string;
	readonly serializedState: string;
	readonly historyState: Readonly<Record<string, unknown>>;
	readonly failures: readonly unknown[];
}
