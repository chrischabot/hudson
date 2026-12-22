import * as Effect from "effect/Effect";
import {
	type AppWorkspaceData,
	SETTINGS_TEXT_SIZES,
	type ThreadViewData,
	type ThreadViewerModel,
} from "../workspace-views.ts";
import { paletteDestination } from "./palette.ts";
import {
	type AppRootMessage,
	AppRootMsg,
	dismissToast,
	elementsEvent,
	pageThread,
	toggleToolGroup,
	toggleToolOutput,
	transcriptAction,
} from "./root-messages.ts";
import type { HudsonAppController, HudsonAppShellProps } from "./types.ts";
import type { ShellWorkbenchHooks } from "./view.ts";
import { editedSettings } from "./workspace-defaults.ts";

export function applyPdfViewChange(
	prev: AppWorkspaceData,
	threadId: string,
	viewerId: string,
	change: { readonly kind: "page" | "zoom"; readonly value: number },
): AppWorkspaceData {
	const thread = prev.threads[threadId];
	if (thread === undefined || !Number.isFinite(change.value)) return prev;
	const applyPdfChange = (viewer: ThreadViewerModel) => {
		if (viewer.kind !== "pdf" || viewer.viewerId !== viewerId) return null;
		const pageCount = viewer.controller?.getStats().pageCount ?? viewer.pageCount;
		if (pageCount < 1) return null;
		return change.kind === "page"
			? {
					...viewer,
					pageCount,
					page: Math.max(1, Math.min(pageCount, Math.trunc(change.value))),
				}
			: { ...viewer, pageCount, zoom: Math.max(0.25, Math.min(4, change.value)) };
	};
	const nextActive = thread.activeViewer ? applyPdfChange(thread.activeViewer) : null;
	if (nextActive !== null) {
		return {
			...prev,
			threads: { ...prev.threads, [threadId]: { ...thread, activeViewer: nextActive } },
		};
	}
	if (thread.dockItems) {
		for (const [key, item] of Object.entries(thread.dockItems)) {
			if (item.kind !== "viewer") continue;
			const nextDock = applyPdfChange(item.viewer);
			if (nextDock !== null) {
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: {
							...thread,
							dockItems: {
								...thread.dockItems,
								[key]: { ...item, viewer: nextDock },
							},
						},
					},
				};
			}
		}
	}
	return prev;
}

export function applyToolDisclosure(
	prev: AppWorkspaceData,
	threadId: string,
	key: string,
	kind: "group" | "output",
): AppWorkspaceData {
	const thread = prev.threads[threadId];
	if (thread === undefined) return prev;
	const defaults = thread.rows.flatMap((row) =>
		row.kind === "tool-group" && row.collapsed ? [row.groupId] : [],
	);
	const current =
		kind === "group" ? (thread.collapsedToolGroups ?? defaults) : thread.expandedToolOutputs;
	const next = new Set(current);
	if (next.has(key)) next.delete(key);
	else next.add(key);
	return {
		...prev,
		threads: {
			...prev.threads,
			[threadId]:
				kind === "group"
					? { ...thread, collapsedToolGroups: next }
					: { ...thread, expandedToolOutputs: next },
		},
	};
}

export function applyQuestionnaireAnswer(
	prev: AppWorkspaceData,
	interactionId: string,
	questionId: string,
	patch: {
		readonly single?: string;
		readonly multi?: readonly string[];
		readonly text?: string;
	},
): AppWorkspaceData {
	let changed = false;
	const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
	for (const [tid, thread] of Object.entries(prev.threads)) {
		if (thread.questionnaire?.interactionId === interactionId) {
			changed = true;
			nextThreads[tid] = {
				...thread,
				questionnaire: {
					...thread.questionnaire,
					error: undefined,
					...(thread.questionnaire.mcp && questionId === "mcp_action"
						? {
								questions: [
									thread.questionnaire.mcp.prompt,
									...(patch.single === "accept"
										? thread.questionnaire.mcp.fields.map((field) => field.question)
										: []),
								],
								stepIndex: 0,
							}
						: {}),
					answers: {
						...(thread.questionnaire.mcp && questionId === "mcp_action" && patch.single !== "accept"
							? {}
							: thread.questionnaire.answers),
						[questionId]: {
							...thread.questionnaire.answers[questionId],
							...patch,
						},
					},
				},
			};
		}
	}
	return changed ? { ...prev, threads: nextThreads } : prev;
}

export function applyQuestionnaireStep(
	prev: AppWorkspaceData,
	interactionId: string,
	delta: -1 | 1,
): AppWorkspaceData {
	let changed = false;
	const nextThreads: Record<string, ThreadViewData> = { ...prev.threads };
	for (const [tid, thread] of Object.entries(prev.threads)) {
		if (thread.questionnaire?.interactionId === interactionId) {
			changed = true;
			const maxIdx = Math.max(0, thread.questionnaire.questions.length - 1);
			const nextStep = Math.max(0, Math.min(maxIdx, thread.questionnaire.stepIndex + delta));
			nextThreads[tid] = {
				...thread,
				questionnaire: { ...thread.questionnaire, stepIndex: nextStep },
			};
		}
	}
	return changed ? { ...prev, threads: nextThreads } : prev;
}

export function applySettingsFieldChange(
	prev: AppWorkspaceData,
	field: string,
	value: string | boolean | number,
): AppWorkspaceData {
	const s = prev.settings;
	const next = editedSettings(s);
	switch (field) {
		case "followUp":
			return value === "steer" || value === "queue"
				? { ...prev, settings: { ...next, followUp: value } }
				: prev;
		case "textSize": {
			const size = SETTINGS_TEXT_SIZES.find((entry) => entry.textSize === value);
			return size
				? {
						...prev,
						settings: { ...next, textSize: size.textSize, fontScale: size.fontScale },
					}
				: prev;
		}
		case "notificationsEnabled":
			return { ...prev, settings: { ...next, notificationsEnabled: Boolean(value) } };
		case "notificationSound":
			return { ...prev, settings: { ...next, notificationSound: Boolean(value) } };
		case "sectionFilter":
			return { ...prev, settings: { ...s, sectionFilter: String(value) } };
		case "keyboardFilter":
			return { ...prev, settings: { ...s, keyboardFilter: String(value) } };
		case "toolSecretName":
			return { ...prev, settings: { ...next, toolSecretName: String(value) } };
		case "toolSecretValue":
			return { ...prev, settings: next };
		default:
			return prev;
	}
}

export function executePaletteSelection(
	ctrl: HudsonAppController,
	value: string,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		const item = ctrl
			.getState()
			.paletteState.groups.flatMap((group) => group.items)
			.find((candidate) => `${candidate.kind}:${candidate.id}` === value);
		if (item === undefined || item.disabledReason !== undefined) return;
		const destination = paletteDestination(item);
		if (destination === null || !(yield* ctrl.palette.recordPick(item))) return;
		yield* ctrl.closeCommandPalette();
		if (item.kind === "command" && item.id === "thread.debug") {
			yield* ctrl.createDebugThread();
			return;
		}
		if (item.kind === "command" && item.id === "view.sortie") {
			ctrl.dispatchWorkbenchAction({ type: "sortie.toggle" });
			return;
		}
		if (
			item.kind === "command" &&
			(item.id === "app.settings" || item.id === "app.keyboard-shortcuts")
		) {
			yield* ctrl.openSettings(item.id === "app.settings" ? "general" : "keyboard");
		} else {
			yield* ctrl.navigate(destination);
		}
	});
}

export function buildShellViewCallbacks(
	noopMsg: AppRootMessage,
): HudsonAppShellProps<AppRootMessage>["callbacks"] {
	return {
		onNavigate: (href) => AppRootMsg.Navigate({ href }),
		onSessionDetails: () => AppRootMsg.OpenSessionDetails(),
		onOpenSettings: (screenId, triggerId) =>
			AppRootMsg.OpenSettings({
				screenId,
				...(triggerId !== undefined ? { triggerId } : {}),
			}),
		onCloseSettings: () => AppRootMsg.CloseSettings(),
		onCloseCompactPanel: () => AppRootMsg.CloseCompactPanel(),
		onToggleSidebar: (open) => AppRootMsg.ToggleSidebar({ open }),
		onSidebarResizeKey: (key) => AppRootMsg.SidebarResizeKey({ key }),
		onSplitDrag: (region, size, container) => AppRootMsg.SplitDrag({ region, size, container }),
		onInspectorSplitKey: (key) => AppRootMsg.SplitKey({ region: "inspector", key }),
		onBottomSplitKey: (key) => AppRootMsg.SplitKey({ region: "bottom", key }),
		onOpenPalette: () => AppRootMsg.OpenPalette(),
		onClosePalette: () => AppRootMsg.ClosePalette(),
		onPaletteInput: (input) => AppRootMsg.PaletteInput({ input }),
		onPaletteSelect: (value) =>
			value === null ? AppRootMsg.Refresh() : AppRootMsg.PaletteSelect({ value }),
		onPaletteRetry: (sourceName) => AppRootMsg.PaletteRetry({ sourceName }),
		onConfirmDeploymentReload: () => noopMsg,
		onDismissToast: dismissToast,
		onSelectDirectoryRow: (threadId) => AppRootMsg.SelectDirectoryRow({ threadId }),
		onBulkArchive: (threadIds) => AppRootMsg.BulkArchive({ threadIds: [...threadIds] }),
		onUndoArchive: () => AppRootMsg.UndoArchive(),
		onThreadAction: (threadId, action) => AppRootMsg.ThreadAction({ threadId, action }),
		onThreadActionConfirm: (threadId, confirmed) =>
			AppRootMsg.ThreadActionConfirm({ threadId, confirmed }),
		onThreadRename: (threadId, title) => AppRootMsg.ThreadRename({ threadId, title }),
		onThreadApproval: (threadId, interactionId, decision) =>
			AppRootMsg.ThreadApproval({ threadId, interactionId, decision }),
		onComposerChange: (threadId, value, caret) =>
			AppRootMsg.ComposerChange({ threadId, value, caret }),
		onComposerSubmit: (threadId, whenBusy) => AppRootMsg.ComposerSubmit({ threadId, whenBusy }),
		onComposerStop: (threadId) => AppRootMsg.ComposerStop({ threadId }),
		onComposerWhenBusy: (threadId, mode) => AppRootMsg.ComposerWhenBusy({ threadId, mode }),
		onThreadSearchChange: (threadId, query) => AppRootMsg.ThreadSearchChange({ threadId, query }),
		onThreadSearchStep: (threadId, direction) =>
			AppRootMsg.ThreadSearchStep({ threadId, direction }),
		onThreadSearchClose: (threadId) => AppRootMsg.ThreadSearchClose({ threadId }),
		onPageThread: pageThread,
		onDiffModeChange: (threadId, viewerId, mode) =>
			AppRootMsg.ChangeDiffMode({ threadId, viewerId, mode }),
		onPdfPageChange: (threadId, viewerId, value) =>
			AppRootMsg.ChangePdfView({ threadId, viewerId, change: { kind: "page", value } }),
		onPdfZoomChange: (threadId, viewerId, value) =>
			AppRootMsg.ChangePdfView({ threadId, viewerId, change: { kind: "zoom", value } }),
		onToggleToolGroup: toggleToolGroup,
		onToggleToolOutput: toggleToolOutput,
		onScrollerGeometry: (threadId, geometry) =>
			AppRootMsg.Scroller({ threadId, change: { kind: "geometry", ...geometry } }),
		onScrollerInterrupt: (threadId, input, key) =>
			AppRootMsg.Scroller({ threadId, change: { kind: "interrupt", input, key } }),
		onScrollerScroll: (threadId, top) =>
			AppRootMsg.Scroller({ threadId, change: { kind: "scroll", top } }),
		onJumpToBottom: (threadId) => AppRootMsg.Scroller({ threadId, change: { kind: "bottom" } }),
		onQuestionnaireSingle: (interactionId, questionId, value) =>
			AppRootMsg.QuestionnaireSingle({ interactionId, questionId, value }),
		onQuestionnaireMulti: (interactionId, questionId, values) =>
			AppRootMsg.QuestionnaireMulti({ interactionId, questionId, values: [...values] }),
		onQuestionnaireText: (interactionId, questionId, value) =>
			AppRootMsg.QuestionnaireText({ interactionId, questionId, value }),
		onQuestionnaireStep: (interactionId, delta) =>
			AppRootMsg.QuestionnaireStep({ interactionId, delta }),
		onQuestionnaireSubmit: (interactionId) => AppRootMsg.QuestionnaireSubmit({ interactionId }),
		onHostHalt: (hostId) => AppRootMsg.HostHalt({ hostId }),
		onAccountHalt: (set) => AppRootMsg.AccountHalt({ set }),
		onDirectorySearch: (query) => AppRootMsg.DirectorySearch({ query }),
		onInbox: (event) => AppRootMsg.Inbox({ event }),
		onRoomDrawerChange: (open) => AppRootMsg.RoomDrawerChange({ open }),
		onMemoryCorrect: (memoryId) => AppRootMsg.MemoryCorrect({ memoryId }),
		onMemoryForget: (memoryId) => AppRootMsg.MemoryForget({ memoryId }),
		onSpaceSqlChange: (sql) => AppRootMsg.SpaceSqlChange({ sql }),
		onSpaceRefresh: () => noopMsg,
		onEventToggle: (ruleId, enabled) => AppRootMsg.EventToggle({ ruleId, enabled }),
		onPairLinkChange: (link) => AppRootMsg.PairLinkChange({ link }),
		onPairSubmit: (link) => AppRootMsg.PairSubmit({ link }),
		onProductTelemetryChange: (usage, crashes) =>
			AppRootMsg.ProductTelemetryChange({ usage, crashes }),
		onSettingsThemeChange: (theme) => AppRootMsg.SettingsTheme({ theme }),
		onSettingsFieldChange: (field, value) => AppRootMsg.SettingsFieldChange({ field, value }),
		onSettingsSave: (screenId) => AppRootMsg.SettingsSave({ screenId }),
		onViewerPlacement: (viewerId, placement) =>
			AppRootMsg.ViewerPlacementChange({ viewerId, placement }),
		onViewerClose: (viewerId) => AppRootMsg.ViewerClose({ viewerId }),
		onPlanDecision: (planId, revision, decision) =>
			AppRootMsg.PlanDecision({ planId, revision, decision }),
		onProposalPick: (payload) => wb({ type: "proposal.pick", roleId: payload.roleId }),
		onProposalLaunch: (proposal) => wb({ type: "proposal.launch", proposal }),
		onProposalPickerEvent: (event) => wb({ type: "proposal.picker", event }),
		onTeamSharingEvent: (event) => wb({ type: "teamSharing.event", event }),
		onElements: elementsEvent,
		onTranscriptAction: transcriptAction,
	};
}

const wb = (payload: unknown) => AppRootMsg.Workbench({ payload });

export function buildWorkbenchHooks(
	snap: ReturnType<HudsonAppController["getState"]>,
): ShellWorkbenchHooks<AppRootMessage> {
	return {
		inspectorTab: snap.inspectorTab,
		onSelectInspectorTab: (tab) => wb({ type: "inspector.tab", tab }),
		splitThread: snap.splitThread,
		onSplitDropThread: (threadId, side) => wb({ type: "split.drop", threadId, side }),
		onSelectSplitThread: (threadId) => wb({ type: "split.select", threadId }),
		onCloseSplitSide: (side) => wb({ type: "split.close", side }),
		onUnsplit: wb({ type: "split.unsplit" }),
		onSplitRatioCommit: (ratio) => wb({ type: "split.ratio", ratio }),
		onSplitDividerKey: (key) => wb({ type: "split.key", key }),
		onFocusSplitPane: (side) => wb({ type: "split.focus", side }),
		tabSearch: {
			...snap.tabSearch,
			onOpen: (mode) => wb({ type: "tab.open", mode }),
			onQueryChange: (query) => wb({ type: "tab.query", query }),
			onSelectItem: (item) => wb({ type: "tab.select", item }),
			onMoveSelection: (delta) => wb({ type: "tab.move", delta }),
			onModeChange: (mode) => wb({ type: "tab.mode", mode }),
			onClose: wb({ type: "tab.close" }),
		},
		...(snap.decisionDock.items.length > 0
			? {
					decisionDock: {
						state: snap.decisionDock,
						callbacks: {
							onToggleFold: () => wb({ type: "dock.fold" }),
							onToggleRow: (itemId) => wb({ type: "dock.row", itemId }),
							onDismiss: (itemId, version) => wb({ type: "dock.dismiss", itemId, version }),
							onAnswer: (itemId, optionIndex) =>
								wb({
									type: "dock.answer",
									itemId,
									optionIndex,
									actionKind: snap.workspace.inbox.cachedDetails?.[itemId]?.action?.kind,
								}),
						},
					},
				}
			: {}),
	};
}
