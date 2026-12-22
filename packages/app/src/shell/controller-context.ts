import type {
	AccountScopeKey,
	ClientPersistenceService,
	DurableOutboxService,
	PersistenceError,
	TranscriptEntry,
} from "@hudson/client";
import type { PdfViewerController } from "@hudson/elements";
import type { DeploymentNoticeState } from "@hudson/platform";
import type { TranscriptRow } from "@hudson/shared/conversation";
import type {
	ConnectedViewerHostController,
	SidebarState,
	SplitPanelState,
	ToastService,
	ViewerBounds,
} from "@hudson/ui";
import type {
	CommandPaletteEngineService,
	CommandPaletteState,
	CommandRegistry,
	DurableReceiptCoordinatorService,
	HostHistoryAdapterService,
	HostHistorySnapshot,
	HostViewportFacts,
	OverlayStackPolicyService,
	PaletteItem,
	PanelDockStoreService,
	ShellLayoutPolicyService,
	ShellLayoutSnapshot,
	SplitThreadState,
} from "@hudson/ui-logic";
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Redacted from "effect/Redacted";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Scope from "effect/Scope";
import type { RoomExtrasRenderer } from "../frontstage-view.ts";
import type { DecisionDockState } from "../inbox/decision-dock.ts";
import type {
	ClientBootGateService,
	HudsonAppServiceMap,
	LiveThreadProjection,
	RowRenderInstrumentation,
} from "../runtime.ts";
import type { DeliverableChip } from "../workspace-views/directory.ts";
import type { AppWorkspaceData, HostScreensView } from "../workspace-views.ts";
import type { InspectorRailTab } from "./inspector-rail.ts";
import type { PlacementUndoItem } from "./rail.ts";
import type {
	CreateHudsonAppControllerOptions,
	HudsonAppController,
	ShellConnectedViewerDescriptor,
	TabSearchState,
} from "./types.ts";

interface PendingPopstateTarget {
	readonly entryKey: string;
	readonly href: string;
	readonly expiresAt: number;
	fiber?: Fiber.Fiber<unknown, unknown> | undefined;
}

interface PdfSubscriptionEntry {
	controller: PdfViewerController;
	unsubscribe: () => void;
}

interface ThreadRunState {
	user: number;
	end: number;
	failedEnd: number;
}

export interface ShellControllerState {
	revision: number;
	actionSeq: number;
	hydrated: boolean;
	layoutSnap: ShellLayoutSnapshot;
	historySnap: HostHistorySnapshot;
	paletteSnap: CommandPaletteState;
	sidebarState: SidebarState;
	inspectorSplit: SplitPanelState;
	bottomSplit: SplitPanelState;
	workspace: AppWorkspaceData;
	deploymentNotice: DeploymentNoticeState;
	hostScreensRenderer: HostScreensView | undefined;
	roomExtrasRenderer: RoomExtrasRenderer | undefined;
	lastArchived: readonly string[];
	attachedWindow: Window | null;
	attachedWindowCleanup: (() => void) | null;
	reconcilingPopstate: boolean;
	initialBrowserHistorySynced: boolean;
	stagedToolSecret: Redacted.Redacted<string> | undefined;
	inspectorTab: InspectorRailTab;
	splitThread: SplitThreadState;
	tabSearch: TabSearchState;
	placementUndo: readonly PlacementUndoItem[];
	placementUndoExpanded: boolean;
	deliverablesByThread: ReadonlyMap<string, readonly DeliverableChip[]>;
	decisionDock: DecisionDockState;
}

export interface ShellControllerRuntime {
	readonly controllerId: string;
	readonly scope: AccountScopeKey;
	readonly scopeKey: string;
	readonly options: CreateHudsonAppControllerOptions;
	readonly controllerScope: Scope.Closeable;
	readonly explicitViewport: boolean;
	readonly defaultWin: Window | null;
	readonly staticPaletteItems: readonly PaletteItem[];
	readonly toasterContext: Context.Context<ToastService>;
	readonly toaster: ToastService["Service"];
	readonly services: HudsonAppServiceMap;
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
	readonly atomRegistry: AtomRegistry.AtomRegistry;
	readonly instrumentation: RowRenderInstrumentation;
	readonly viewerHost: ConnectedViewerHostController | undefined;
	readonly state: ShellControllerState;
	readonly connectedViewers: Map<string, ShellConnectedViewerDescriptor>;
	readonly inlineAnchorBounds: Map<string, ViewerBounds>;
	readonly closedViewerIds: Set<string>;
	readonly internalProjections: Map<string, LiveThreadProjection>;
	readonly threadRuns: Map<string, ThreadRunState>;
	readonly listeners: Set<() => void>;
	readonly pendingPopstateTargets: PendingPopstateTarget[];
	readonly pdfSubscriptions: Map<string, PdfSubscriptionEntry>;
	readonly notify: () => void;
	readonly nextIntentId: (prefix: string) => string;
	readonly isEnrolled: () => boolean;
	readonly stageDeparture: () => void;
	readonly fetchThreadPage: (
		hostId: string,
		threadId: string,
		range: { readonly startEntryId: number; readonly endEntryId: number },
	) => Effect.Effect<readonly TranscriptEntry[], unknown>;
	readonly flushOutbox: Effect.Effect<void, unknown>;
	readonly saveComposerDraft: (threadId: string, text: string) => Effect.Effect<void>;
	refreshUiReceipts: () => Effect.Effect<void, PersistenceError>;
	syncThreadViewersToHost: () => void;
	applyReconciledThreadRows: (
		threadId: string,
		nextRows: readonly TranscriptRow[],
		meta?: { readonly conversationId?: string; readonly historyGeneration?: number },
	) => void;
	syncHistory: (next: HostHistorySnapshot) => void;
	syncBrowserHistory: (
		action: "push" | "replace" | "go",
		next: HostHistorySnapshot,
		delta?: number,
	) => void;
	applyViewportFacts: (patch: Partial<HostViewportFacts>) => Effect.Effect<ShellLayoutSnapshot>;
	restoreFocusTarget: (focusTargetId: string) => void;
	getController: () => HudsonAppController;
}
