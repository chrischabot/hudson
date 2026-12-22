import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { DirectorySnapshot, HostRecord, StoredUiReceiptRecord } from "@hudson/client";
import type {
	BrowserFrameController,
	ComposerAttachment,
	ComposerWhenBusy,
	ConversationRowCallbacks,
	DiffViewerController,
	DiffViewMode,
	HighlightedCode,
	HtmlRenderController,
	McpAppController,
	OwnerAcceptanceStatus,
	PdfViewerController,
	PlanStepItem,
	ReportProofEvidence,
	ReportVerificationStatus,
	TerminalViewerController,
	ThreadSearchHit,
	VoiceDictationState,
} from "@hudson/elements";
import type { ReplySpeed } from "@hudson/protocol/model-roles";
import type { HostReach, QueuedInput, TranscriptRow } from "@hudson/shared/conversation";
import type { TeamProposalCardProps } from "@hudson/shared/ui-catalog";
import type {
	MessageScrollerSnapshot,
	QuestionnaireAnswerValue,
	QuestionnaireQuestion,
	ThemeMode,
	UserScrollInterruptKind,
	ViewerBounds,
} from "@hudson/ui";
import type {
	KeyPlatform,
	MemoryEntry,
	PanelScopeState,
	SettingsProbeKind,
	SettingsScreenId,
} from "@hudson/ui-logic";
import type { MemoryInspectorState } from "@hudson/ui-logic/memory";
import type { PickerData, ThreadAgent } from "../agents/model.ts";
import type { ProposalAgentSelection } from "../agents/view.ts";
import type { ElementsEvent } from "../elements-actions.ts";
import type { FrontstageData } from "../frontstage-view.ts";
import type { InboxEvent, InboxViewData } from "../inbox/model.ts";
import type { McpQuestionnaire } from "../mcp-questions.ts";
import type { MemoryInspectorCommand } from "../memory-inspector/view.ts";
import type { ReviewViewData } from "../review/model.ts";
import type { RowRenderInstrumentation } from "../runtime.ts";
import type { SimulatorPaneEvent, SimulatorPaneViewData } from "../simulator/pane.ts";
import type { TeamSharingEvent, TeamSharingViewData } from "../team-sharing/view.ts";
import type { OnboardingWizardCallbacks, OnboardingWizardState } from "./onboarding.ts";

export type ResolvedWorkspaceScreen =
	| {
			readonly kind: "thread";
			readonly threadId: string;
			readonly hostId?: string;
			readonly projectId?: string;
			readonly staffId?: string;
			readonly isNew: boolean;
	  }
	| { readonly kind: "needs-you"; readonly itemId?: string }
	| { readonly kind: "today" }
	| { readonly kind: "prs" }
	| { readonly kind: "archive" }
	| { readonly kind: "chats" }
	| { readonly kind: "projects"; readonly projectId?: string; readonly tab?: string }
	| { readonly kind: "chief"; readonly shareTitle?: string; readonly shareText?: string }
	| { readonly kind: "hosts"; readonly hostId?: string }
	| { readonly kind: "spaces"; readonly slug?: string }
	| { readonly kind: "pair" }
	| { readonly kind: "welcome" }
	| { readonly kind: "settings"; readonly screenId: SettingsScreenId }
	| { readonly kind: "error"; readonly code?: string; readonly message?: string }
	| { readonly kind: "not-found"; readonly pathname: string };

export type DockItem =
	| { readonly kind: "log"; readonly title: string; readonly text: string }
	| { readonly kind: "viewer"; readonly title: string; readonly viewer: ThreadViewerModel };

export type ThreadViewerModel =
	| {
			readonly kind: "diff";
			readonly viewerId: string;
			readonly fileName: string;
			readonly before: string;
			readonly after: string;
			readonly mode: DiffViewMode;
			readonly controller?: DiffViewerController;
	  }
	| {
			readonly kind: "code";
			readonly viewerId: string;
			readonly fileName: string;
			readonly lang: string;
			readonly code: string;
	  }
	| {
			readonly kind: "pdf";
			readonly viewerId: string;
			readonly title: string;
			readonly page: number;
			readonly pageCount: number;
			readonly zoom: number;
			readonly controller?: PdfViewerController;
	  }
	| {
			readonly kind: "browser";
			readonly viewerId: string;
			readonly url: string;
			readonly title?: string;
			readonly connected?: boolean;
			readonly controller?: BrowserFrameController;
	  }
	| {
			readonly kind: "terminal";
			readonly viewerId: string;
			readonly title: string;
			readonly ptyId: string;
			readonly searchQuery?: string;
			readonly controller?: TerminalViewerController;
	  }
	| {
			readonly kind: "mcp-app";
			readonly viewerId: string;
			readonly title: string;
			readonly server: string;
			readonly controller?: McpAppController;
	  }
	| {
			readonly kind: "html-render";
			readonly viewerId: string;
			readonly title: string;
			readonly sandboxOrigin: string;
			readonly html?: string;
			readonly height?: number;
			readonly controller?: HtmlRenderController;
	  }
	| {
			readonly kind: "artifact";
			readonly viewerId: string;
			readonly title: string;
			readonly revision: number;
			readonly html: string;
			readonly height?: number;
	  }
	| {
			readonly kind: "video";
			readonly viewerId: string;
			readonly title: string;
			readonly streamUrl: string;
			readonly mediaType: string;
			readonly lightboxOpen?: boolean | undefined;
	  };

export type ThreadActionKind =
	| "regenerate"
	| "rewind"
	| "fork"
	| "interrupt"
	| "continue"
	| "rename"
	| "pin"
	| "archive"
	| "export"
	| "delete";

interface ThreadQuestionnaireData {
	readonly mcp?: McpQuestionnaire;
	readonly planRevision?: number | undefined;
	readonly interactionId: string;
	readonly revision?: number | undefined;
	readonly questions: readonly QuestionnaireQuestion[];
	readonly stepIndex: number;
	readonly answers: Readonly<Record<string, QuestionnaireAnswerValue>>;
	readonly error?: string | undefined;
	readonly submitting?: boolean | undefined;
	readonly receiptStatus?: string | undefined;
}

interface ThreadApprovalData {
	readonly interactionId: string;
	readonly revision: number;
	readonly tool: string;
	readonly title: string;
	readonly detail?: string | undefined;
	readonly submitting?: boolean | undefined;
	readonly error?: string | undefined;
}

export interface ThreadViewData {
	readonly threadId: string;
	readonly hostId: string;
	readonly conversationId: string;
	readonly historyGeneration: number;
	readonly title: string;
	readonly running: boolean;
	readonly rows: readonly TranscriptRow[];
	readonly selectedRowKey: string | null;
	readonly scrollerSnapshot: MessageScrollerSnapshot;
	readonly widthBucket: number;
	readonly fontScale: number;
	readonly searchOpen: boolean;
	readonly searchQuery: string;
	readonly searchHits: readonly ThreadSearchHit[];
	readonly searchActiveIndex: number;
	readonly composerDraft: string;
	readonly composerWhenBusy: ComposerWhenBusy;
	readonly composerAttachments: readonly ComposerAttachment[];
	readonly composerQueuedInputs: readonly QueuedInput[];
	readonly composerDraftConflict?: string;
	readonly composerVoice?: VoiceDictationState;
	readonly composerCaret?: number | undefined;
	readonly composerCompletionIndex?: number | undefined;
	readonly composerCompletionDismissed?: string | undefined;
	readonly composerDropActive?: boolean | undefined;
	readonly composerSpeed?: ReplySpeed | undefined;
	readonly dockScope?: PanelScopeState | undefined;
	readonly dockItems?: Readonly<Record<string, DockItem>> | undefined;
	readonly questionnaire?: ThreadQuestionnaireData;
	readonly approval?: ThreadApprovalData;
	readonly activeViewer?: ThreadViewerModel;
	readonly collapsedToolGroups?: ReadonlySet<string>;
	readonly expandedToolOutputs?: ReadonlySet<string>;
	readonly highlightedBlocks?: Readonly<Record<string, HighlightedCode>>;
	readonly sandboxOrigin?: string;
	readonly htmlControllers?: Readonly<Record<string, HtmlRenderController>>;
	readonly mcpAppControllers?: Readonly<Record<string, McpAppController>>;
	readonly lastReceipt?: Pick<
		StoredUiReceiptRecord,
		"requestId" | "revision" | "operationKind" | "targetKey"
	>;
	readonly lastReceiptStatus?: string | undefined;
	readonly lastActionError?: string | undefined;
	readonly pendingAction?:
		| {
				readonly kind: ThreadActionKind;
				readonly label: string;
				readonly entryId: number;
				readonly restoreFiles?: boolean;
		  }
		| undefined;
}

interface ProjectPlanData {
	readonly planId: string;
	readonly revision: number;
	readonly title: string;
	readonly summary?: string;
	readonly steps: readonly PlanStepItem[];
	readonly assumptions: readonly string[];
	readonly feedback?: string;
}

export interface ProjectReportData {
	readonly reportId: string;
	readonly title: string;
	readonly summary: string;
	readonly verificationStatus: ReportVerificationStatus;
	readonly acceptanceStatus: OwnerAcceptanceStatus;
	readonly evidence: readonly ReportProofEvidence[];
}

interface SpaceSqlData {
	readonly slug: string;
	readonly title: string;
	readonly description?: string;
	readonly sqlQuery: string;
	readonly columns: readonly { readonly key: string; readonly label: string }[];
	readonly rows: readonly Readonly<Record<string, string | number | boolean | null | undefined>>[];
}

interface EventInvestigationData {
	readonly ruleId: string;
	readonly name: string;
	readonly trigger: string;
	readonly prompt: string;
	readonly enabled: boolean;
}

export interface ProjectAndChiefViewData extends FrontstageData {
	readonly projectId: string;
	readonly projectName: string;
	readonly goal: string;
	readonly instructions: string;
	readonly plan?: ProjectPlanData;
	readonly reports: readonly ProjectReportData[];
	readonly memories: readonly MemoryEntry[];
	readonly space?: SpaceSqlData;
	readonly events: readonly EventInvestigationData[];
	readonly proposalCard?:
		| {
				readonly card: TeamProposalCardProps;
				readonly rawProposal?: unknown;
				readonly activePicker?: { readonly roleId: string; readonly data: PickerData } | undefined;
				readonly selections?: readonly ProposalAgentSelection[] | undefined;
		  }
		| undefined;
}

export interface HostScreenItem {
	readonly host: HostRecord;
	readonly reach: HostReach;
	readonly directCarrier: string | null;
	readonly halted: boolean;
	readonly lastReceiptStatus?: string;
}

export type ThemePreference = ThemeMode | "system";

export const PROBE_LABELS: Readonly<Record<SettingsProbeKind, string>> = {
	ReadFacts: "Show version",
	ToolServerProbe: "Test tool servers",
};

export const SETTINGS_TEXT_SIZES = [
	{ textSize: 14, fontScale: 0.9, label: "90%" },
	{ textSize: 16, fontScale: 1, label: "100%" },
	{ textSize: 18, fontScale: 1.15, label: "115%" },
] as const;

type SettingsTextSize = (typeof SETTINGS_TEXT_SIZES)[number]["textSize"];

export interface SettingsViewData {
	readonly activeScreen: SettingsScreenId;
	readonly theme: ThemeMode;
	readonly themePreference: ThemePreference;
	readonly textSize: SettingsTextSize;
	readonly fontScale: number;
	readonly followUp: "steer" | "queue";
	readonly notificationsEnabled: boolean;
	readonly notificationSound: boolean;
	readonly productUsage?: boolean;
	readonly productCrashes?: boolean;
	readonly shortcuts?: { readonly platform: KeyPlatform; readonly surface: "desktop" | "web" };
	readonly accountId: string;
	readonly hostId: string;
	readonly keyboardFilter?: string;
	readonly sectionFilter?: string;
	readonly toolSecretName?: string;
	readonly toolSecretField?: number;
	readonly lastSavedScreen?: SettingsScreenId | undefined;
	readonly lastReceiptStatus?: "applied" | "failed" | undefined;
	readonly errorMessage?: string | undefined;
	readonly live?: unknown;
}

export type HostScreenTarget =
	| { readonly kind: "settings"; readonly screenId: SettingsScreenId }
	| { readonly kind: "hosts"; readonly hostId?: string }
	| { readonly kind: "spaces"; readonly slug?: string }
	| { readonly kind: "sources"; readonly projectId: string };

export interface HostScreensView {
	readonly replaces: (target: HostScreenTarget) => boolean;
	readonly render: <Msg>(
		h: Html.H<Msg>,
		target: HostScreenTarget,
		live: unknown,
	) => View.Content<Msg, never>;
}

export interface PairViewData {
	readonly link: string;
	readonly error?: string | undefined;
}

interface OpenAiSignInBannerState {
	readonly status: "signed_out" | "pending" | "failed";
	readonly authUrl?: string;
	readonly error?: string;
}

export interface AppWorkspaceData {
	readonly whiteboardAvailable?: boolean;
	readonly scopeKey: string;
	readonly nowMs: number;
	readonly directory: DirectorySnapshot;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly directoryOrder: "activity" | "host";
	readonly directoryQuery?: string;
	readonly deliverablesByThread?:
		| ReadonlyMap<
				string,
				readonly {
					readonly id: string;
					readonly kind: "pr" | "deliverable" | "artifact";
					readonly label: string;
					readonly href?: string | undefined;
					readonly status?: string | undefined;
				}[]
		  >
		| undefined;
	readonly selectedThreadIds: ReadonlySet<string>;
	readonly activeThreadId: string | null;
	readonly threads: Readonly<Record<string, ThreadViewData>>;
	readonly inbox: InboxViewData;
	readonly review: ReviewViewData | null;
	readonly picker: PickerData | null;
	readonly threadAgent: ThreadAgent | null;
	readonly project: ProjectAndChiefViewData;
	readonly hosts: readonly HostScreenItem[];
	readonly settings: SettingsViewData;
	readonly pair: PairViewData;
	readonly undoAvailable: boolean;
	readonly openAiSignIn?: OpenAiSignInBannerState | undefined;
	readonly replySpeed?: ReplySpeed | undefined;
	readonly onboardingWizard?: OnboardingWizardState | undefined;
	readonly simulator?: SimulatorPaneViewData | undefined;
	readonly teamSharing?: TeamSharingViewData | undefined;
	readonly memoryInspector?: MemoryInspectorState | undefined;
}

export type TranscriptRowAction =
	| { readonly kind: "copy"; readonly rowKey: string; readonly text: string }
	| { readonly kind: "copy-code"; readonly code: string }
	| { readonly kind: "regenerate"; readonly rowKey: string }
	| { readonly kind: "fork"; readonly rowKey: string }
	| { readonly kind: "rewind"; readonly rowKey: string }
	| { readonly kind: "continue"; readonly rowKey: string }
	| { readonly kind: "retry"; readonly rowKey: string }
	| { readonly kind: "branch"; readonly rowKey: string; readonly index: number }
	| { readonly kind: "load-gap"; readonly rowKey: string }
	| { readonly kind: "restore"; readonly checkpointId: string }
	| { readonly kind: "suggested-reply"; readonly reply: string };

export interface WorkspaceViewCallbacks<Msg> {
	readonly onNavigate: (href: string) => Msg;
	readonly onSessionDetails?: () => Msg;
	readonly onOpenSettings: (screenId: SettingsScreenId, triggerId?: string) => Msg;
	readonly onCloseSettings?: () => Msg;
	readonly onSelectDirectoryRow: (threadId: string) => Msg;
	readonly onBulkArchive: (threadIds: readonly string[]) => Msg;
	readonly onUndoArchive: () => Msg;
	readonly onThreadAction: (threadId: string, action: ThreadActionKind) => Msg;
	readonly onThreadActionConfirm: (threadId: string, confirmed: boolean) => Msg;
	readonly onThreadRename: (threadId: string, title: string) => Msg;
	readonly onThreadApproval: (
		threadId: string,
		interactionId: string,
		decision: "allow_once" | "deny",
	) => Msg;
	readonly onComposerChange: (threadId: string, value: string, caret: number) => Msg;
	readonly onComposerSubmit: (threadId: string, whenBusy: ComposerWhenBusy) => Msg;
	readonly onComposerStop: (threadId: string) => Msg;
	readonly onComposerWhenBusy: (threadId: string, mode: ComposerWhenBusy) => Msg;
	readonly onThreadSearchChange: (threadId: string, query: string) => Msg;
	readonly onThreadSearchStep: (threadId: string, direction: "next" | "prev") => Msg;
	readonly onThreadSearchClose: (threadId: string) => Msg;
	readonly onPageThread?: (threadId: string, direction: "earlier" | "later") => Msg;
	readonly onScrollerGeometry?: (threadId: string, geometry: ScrollerGeometry) => Msg;
	readonly onScrollerInterrupt: (
		threadId: string,
		kind: UserScrollInterruptKind,
		key?: string,
	) => Msg;
	readonly onScrollerScroll: (threadId: string, scrollTop: number) => Msg;
	readonly onJumpToBottom: (threadId: string) => Msg;
	readonly onQuestionnaireSingle: (interactionId: string, questionId: string, value: string) => Msg;
	readonly onQuestionnaireMulti: (
		interactionId: string,
		questionId: string,
		values: readonly string[],
	) => Msg;
	readonly onQuestionnaireText: (interactionId: string, questionId: string, value: string) => Msg;
	readonly onQuestionnaireStep: (interactionId: string, delta: -1 | 1) => Msg;
	readonly onQuestionnaireSubmit: (interactionId: string) => Msg;
	readonly onHostHalt: (hostId: string) => Msg;
	readonly onAccountHalt?: (set: boolean) => Msg;
	readonly onDirectorySearch: (query: string) => Msg;
	readonly onInbox: (event: InboxEvent) => Msg;
	readonly onRoomDrawerChange?: (open: boolean) => Msg;
	readonly onMemoryCorrect: (memoryId: string) => Msg;
	readonly onMemoryForget: (memoryId: string) => Msg;
	readonly onSpaceSqlChange: (sql: string) => Msg;
	readonly onSpaceRefresh: (slug: string, prompt: string) => Msg;
	readonly onEventToggle: (ruleId: string, enabled: boolean) => Msg;
	readonly onPairLinkChange: (link: string) => Msg;
	readonly onPairSubmit: (link: string) => Msg;
	readonly onProductTelemetryChange?: (usage: boolean, crashes: boolean) => Msg;
	readonly onSettingsThemeChange: (theme: ThemePreference) => Msg;
	readonly onSettingsFieldChange?: (field: string, value: string | boolean | number) => Msg;
	readonly onSettingsSave?: (screenId: SettingsScreenId) => Msg;
	readonly onViewerPlacement?: (
		viewerId: string,
		placement: "inline" | "dock" | "parked" | "maximised" | "sheet",
	) => Msg;
	readonly onViewerClose?: (viewerId: string) => Msg;
	readonly onReportAccept?: (reportId: string) => Msg;
	readonly onPlanDecision: (
		planId: string,
		revision: number,
		decision: "approve" | "request_changes" | "reject",
	) => Msg;
	readonly conversationRowCallbacks?: ConversationRowCallbacks<Msg>;
	readonly onDiffModeChange?: (threadId: string, viewerId: string, mode: DiffViewMode) => Msg;
	readonly onPdfPageChange?: (threadId: string, viewerId: string, page: number) => Msg;
	readonly onPdfZoomChange?: (threadId: string, viewerId: string, zoom: number) => Msg;
	readonly onToggleToolGroup?: (threadId: string, groupId: string) => Msg;
	readonly onToggleToolOutput?: (threadId: string, stepKey: string) => Msg;
	readonly onElements?: (threadId: string, event: ElementsEvent) => Msg;
	readonly onTranscriptAction?: (threadId: string, action: TranscriptRowAction) => Msg;
	readonly onOnboardingWizard?: OnboardingWizardCallbacks<Msg> | undefined;
	readonly onProposalPick?:
		| ((payload: {
				readonly proposalId: string;
				readonly roleId: string;
				readonly anchor: string;
		  }) => Msg)
		| undefined;
	readonly onProposalLaunch?: ((proposal: TeamProposalCardProps) => Msg) | undefined;
	readonly onProposalPickerEvent?:
		| ((event: { readonly name: string; readonly value?: string }) => Msg)
		| undefined;
	readonly onSimulatorEvent?: ((event: SimulatorPaneEvent) => Msg) | undefined;
	readonly onTeamSharingEvent?: ((event: TeamSharingEvent) => Msg) | undefined;
	readonly onMemoryInspectorCommand?: ((cmd: MemoryInspectorCommand) => Msg) | undefined;
}

export interface RenderSettledRowLazyOptions<Msg> {
	readonly wrapperKey: string;
	readonly row: TranscriptRow;
	readonly selected: boolean;
	readonly theme: ThemeMode;
	readonly widthBucket: number;
	readonly fontScale: number;
	readonly collapsedToolGroups?: ReadonlySet<string> | undefined;
	readonly expandedToolOutputs?: ReadonlySet<string> | undefined;
	readonly highlightedBlocks?: Readonly<Record<string, HighlightedCode>> | undefined;
	readonly sandboxOrigin?: string | undefined;
	readonly htmlControllers?: Readonly<Record<string, HtmlRenderController>> | undefined;
	readonly mcpAppControllers?: Readonly<Record<string, McpAppController>> | undefined;
	readonly callbacks?: ConversationRowCallbacks<Msg> | undefined;
	readonly threadId: string;
	readonly toggleToolGroup?: ((threadId: string, groupId: string) => Msg) | undefined;
	readonly toggleToolOutput?: ((threadId: string, stepKey: string) => Msg) | undefined;
	readonly instrumentation?: RowRenderInstrumentation | undefined;
	readonly elements?: ((threadId: string, event: ElementsEvent) => Msg) | undefined;
	readonly bodySource: string;
	readonly page?: ((threadId: string, direction: "earlier" | "later") => Msg) | undefined;
	readonly rowAction?: ((threadId: string, action: TranscriptRowAction) => Msg) | undefined;
}

export type InlineViewerAnchorSink = (viewerId: string, bounds: ViewerBounds | null) => void;

export interface ScrollerGeometry {
	readonly width: number;
	readonly height: number;
	readonly sizes: readonly { readonly key: string; readonly height: number }[];
}
