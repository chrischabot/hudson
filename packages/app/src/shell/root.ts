import * as Html from "@effect/ui/html/Html";
import type { ThemeMode } from "@hudson/ui";
import { INITIAL_COMMAND_CONTEXT, type SettingsScreenId } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { runElementsEvent } from "../elements-actions.ts";
import type { ThreadActionKind, ThreadViewData } from "../workspace-views.ts";
import { paletteFocusReturns } from "./palette.ts";
import { controllerRegistry, runControllerEffect } from "./registry.ts";
import {
	applyPdfViewChange,
	applyQuestionnaireAnswer,
	applyQuestionnaireStep,
	applySettingsFieldChange,
	applyToolDisclosure,
	buildShellViewCallbacks,
	buildWorkbenchHooks,
	executePaletteSelection,
} from "./root-handlers.ts";
import { type AppRootMessage, AppRootMsg } from "./root-messages.ts";
import type { RoomIntent } from "./types.ts";
import { HudsonAppShell } from "./view.ts";
import {
	createThreadViewData,
	editedSettings,
	resolveTheme,
	whenBusyFor,
} from "./workspace-defaults.ts";

const systemTheme = (): ThemeMode =>
	globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";

type Ctrl = NonNullable<ReturnType<typeof controllerRegistry.get>>;
const withCtrl = (id: string, fn: (ctrl: Ctrl) => void) => {
	const ctrl = controllerRegistry.get(id);
	if (ctrl !== undefined) fn(ctrl);
};
const runCtrl = (id: string, fn: (ctrl: Ctrl) => Effect.Effect<unknown, unknown>) =>
	withCtrl(id, (ctrl) => runControllerEffect(ctrl.controllerId, fn(ctrl)));
const updateCtrl = (id: string, fn: Parameters<Ctrl["updateWorkspace"]>[0]) =>
	withCtrl(id, (ctrl) => ctrl.updateWorkspace(fn));
const patchOrNewThread = (
	id: string,
	threadId: string,
	fn: (thread: ThreadViewData) => ThreadViewData,
) =>
	updateCtrl(id, (prev) => {
		const existing =
			prev.threads[threadId] ??
			(threadId === "_new_"
				? createThreadViewData({
						threadId: "_new_",
						hostId: prev.settings.hostId,
						title: "Start a new thread",
						rows: [],
						composerWhenBusy: whenBusyFor(prev.settings),
					})
				: undefined);
		return existing === undefined
			? prev
			: { ...prev, threads: { ...prev.threads, [threadId]: fn(existing) } };
	});

const room =
	<P>(fn: (payload: P) => RoomIntent) =>
	($: RootCtx, payload: P) => {
		withCtrl($.props.controllerId, (ctrl) =>
			Effect.runSync(PubSub.publish(ctrl.roomIntents, fn(payload))),
		);
		return $.model;
	};
type RootCtx = {
	readonly props: { readonly controllerId: string };
	readonly model: { readonly revision: number };
};
const eff =
	<P>(fn: (ctrl: Ctrl, payload: P) => Effect.Effect<unknown, unknown>) =>
	($: RootCtx, payload: P) => {
		runCtrl($.props.controllerId, (ctrl) => fn(ctrl, payload));
		return $.model;
	};
const upd =
	<P>(fn: (ctrl: Ctrl, payload: P) => void) =>
	($: RootCtx, payload: P) => {
		withCtrl($.props.controllerId, (ctrl) => fn(ctrl, payload));
		return $.model;
	};
const ws =
	<P>(
		fn: (
			prev: Parameters<Parameters<Ctrl["updateWorkspace"]>[0]>[0],
			payload: P,
		) => Parameters<Parameters<Ctrl["updateWorkspace"]>[0]>[0],
	) =>
	($: RootCtx, payload: P) => {
		updateCtrl($.props.controllerId, (prev) => fn(prev, payload));
		return $.model;
	};
const th =
	<P extends { readonly threadId: string }>(fn: (t: ThreadViewData, p: P) => ThreadViewData) =>
	($: RootCtx, p: P) => {
		patchOrNewThread($.props.controllerId, p.threadId, (t) => fn(t, p));
		return $.model;
	};
const qa = <P extends { readonly interactionId: string; readonly questionId: string }>(
	fn: (p: P) => Parameters<typeof applyQuestionnaireAnswer>[3],
) => ws((prev, p: P) => applyQuestionnaireAnswer(prev, p.interactionId, p.questionId, fn(p)));

export const HudsonAppRoot = Html.component({
	name: "HudsonAppRoot",
	props: Schema.Struct({
		controllerId: Schema.String,
	}),
	// invariant(BP05-2.3/B1): root Model stores only an opaque revision integer so HtmlServer.serializeState never leaks row bodies, drafts, or secrets
	model: Schema.Struct({
		revision: Schema.Int,
	}),
	message: AppRootMsg,
}).make({
	init: () => ({ revision: 0 }),
	update: {
		Refresh: ($) => $.evolve({ revision: $.model.revision + 1 }),
		Navigate: ($, { href }) => {
			runCtrl($.props.controllerId, (ctrl) => ctrl.navigate(href));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		OpenSettings: eff((c, p: { readonly screenId: string; readonly triggerId?: string }) =>
			c.openSettings(p.screenId, p.triggerId),
		),
		CloseSettings: eff((c) => c.closeSettings()),
		OpenSessionDetails: upd((c) => {
			if (c.getState().layout.inspectorPlacement === "docked")
				c.handleSplitKey("inspector", "Enter");
			else runControllerEffect(c.controllerId, c.openCompactPanel("inspector"));
		}),
		CloseCompactPanel: eff((c) => c.closeCompactPanel()),
		ToggleSidebar: eff((c, { open }: { readonly open: boolean }) => c.setSidebarOpen(open)),
		SidebarResizeKey: upd((c, { key }: { readonly key: string }) => c.handleSidebarResizeKey(key)),
		SplitDrag: upd(
			(
				c,
				{
					region,
					size,
					container,
				}: {
					readonly region: "inspector" | "bottom";
					readonly size: number;
					readonly container: number;
				},
			) => c.resizeSplit(region, size, container),
		),
		SplitKey: upd(
			(c, { region, key }: { readonly region: "inspector" | "bottom"; readonly key: string }) =>
				c.handleSplitKey(region, key),
		),
		OpenPalette: eff((c) => c.openCommandPalette()),
		ClosePalette: upd((c) => {
			if (c.getState().sidebarState.mode === "overlay" && typeof document !== "undefined") {
				paletteFocusReturns.add(document);
			}
			runControllerEffect(c.controllerId, c.closeCommandPalette());
		}),
		PaletteInput: eff((c, { input }: { readonly input: string }) => c.setPaletteInput(input)),
		PaletteSelect: eff((c, { value }: { readonly value: string }) =>
			executePaletteSelection(c, value),
		),
		PaletteRetry: eff((c, { sourceName }: { readonly sourceName: string }) =>
			c.retryPaletteSource(sourceName),
		),
		SelectDirectoryRow: ws((prev, { threadId }: { readonly threadId: string }) => {
			const next = new Set(prev.selectedThreadIds);
			if (next.has(threadId)) next.delete(threadId);
			else next.add(threadId);
			return { ...prev, selectedThreadIds: next };
		}),
		BulkArchive: eff((c, { threadIds }: { readonly threadIds: readonly string[] }) =>
			c.archiveThreads(threadIds, true),
		),
		UndoArchive: eff((c) => c.archiveThreads([], false)),
		ThreadActionConfirm: eff(
			(c, { threadId, confirmed }: { readonly threadId: string; readonly confirmed: boolean }) =>
				c.confirmThreadAction(threadId, confirmed),
		),
		ThreadRename: eff(
			(c, { threadId, title }: { readonly threadId: string; readonly title: string }) =>
				c.renameThread(threadId, title),
		),
		ThreadApproval: eff(
			(
				c,
				{
					threadId,
					interactionId,
					decision,
				}: {
					readonly threadId: string;
					readonly interactionId: string;
					readonly decision: "allow_once" | "deny";
				},
			) => c.answerThreadApproval(threadId, interactionId, decision),
		),
		ThreadAction: eff(
			(c, { threadId, action }: { readonly threadId: string; readonly action: string }) =>
				c.runThreadAction(threadId, action as ThreadActionKind),
		),
		TranscriptAction: eff(
			(
				c,
				{
					threadId,
					action,
				}: {
					readonly threadId: string;
					readonly action: Parameters<Ctrl["handleTranscriptAction"]>[1];
				},
			) => c.handleTranscriptAction(threadId, action),
		),
		ComposerChange: ($, { threadId, value, caret }) => {
			runCtrl($.props.controllerId, (ctrl) => ctrl.saveComposerDraft(threadId, value));
			patchOrNewThread($.props.controllerId, threadId, (existing) => ({
				...existing,
				composerDraft: value,
				composerCaret: caret,
				composerCompletionIndex: 0,
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		ComposerSubmit: ($, { threadId, whenBusy }) => {
			runCtrl($.props.controllerId, (ctrl) => ctrl.submitComposer(threadId, whenBusy));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		ComposerStop: ($, { threadId }) => {
			runCtrl($.props.controllerId, (ctrl) => ctrl.runThreadAction(threadId, "interrupt"));
			return $.model;
		},
		ComposerWhenBusy: th(
			(
				existing,
				{
					mode,
				}: {
					readonly threadId: string;
					readonly mode: "steer" | "followUp";
				},
			) => ({
				...existing,
				composerWhenBusy: mode,
			}),
		),
		ChangeDiffMode: th(
			(
				thread,
				{
					viewerId,
					mode,
				}: {
					readonly threadId: string;
					readonly viewerId: string;
					readonly mode: "unified" | "split";
				},
			) =>
				thread.activeViewer?.kind === "diff" && thread.activeViewer.viewerId === viewerId
					? { ...thread, activeViewer: { ...thread.activeViewer, mode } }
					: thread,
		),
		ChangePdfView: ws(
			(
				prev,
				{
					threadId,
					viewerId,
					change,
				}: {
					readonly threadId: string;
					readonly viewerId: string;
					readonly change: Parameters<typeof applyPdfViewChange>[3];
				},
			) => applyPdfViewChange(prev, threadId, viewerId, change),
		),
		ToggleToolDisclosure: ws(
			(
				prev,
				{
					threadId,
					key,
					kind,
				}: {
					readonly threadId: string;
					readonly key: string;
					readonly kind: Parameters<typeof applyToolDisclosure>[3];
				},
			) => applyToolDisclosure(prev, threadId, key, kind),
		),
		ThreadSearchChange: th(
			(t, { query }: { readonly threadId: string; readonly query: string }) => ({
				...t,
				searchQuery: query,
				searchActiveIndex: 0,
			}),
		),
		ThreadSearchStep: th(
			(t, { direction }: { readonly threadId: string; readonly direction: "next" | "prev" }) => {
				const len = t.searchHits.length;
				if (len === 0) return t;
				return {
					...t,
					searchActiveIndex: (t.searchActiveIndex + (direction === "next" ? 1 : -1) + len) % len,
				};
			},
		),
		DismissToast: eff((c, { id }: { readonly id: string }) =>
			c.services.notifications.dismissToast(id),
		),
		PageThread: eff(
			(
				c,
				{
					threadId,
					direction,
				}: { readonly threadId: string; readonly direction: "earlier" | "later" },
			) => c.pageThread(threadId, direction),
		),
		ThreadSearchClose: th((t) => ({ ...t, searchOpen: false })),
		QuestionnaireSingle: qa(
			({
				value,
			}: {
				readonly interactionId: string;
				readonly questionId: string;
				readonly value: string;
			}) => ({
				single: value,
			}),
		),
		QuestionnaireMulti: qa(
			({
				values,
			}: {
				readonly interactionId: string;
				readonly questionId: string;
				readonly values: readonly string[];
			}) => ({
				multi: [...values],
			}),
		),
		QuestionnaireText: qa(
			({
				value,
			}: {
				readonly interactionId: string;
				readonly questionId: string;
				readonly value: string;
			}) => ({
				text: value,
			}),
		),
		QuestionnaireStep: ws(
			(
				prev,
				{ interactionId, delta }: { readonly interactionId: string; readonly delta: -1 | 1 },
			) => applyQuestionnaireStep(prev, interactionId, delta),
		),
		QuestionnaireSubmit: eff((c, { interactionId }: { readonly interactionId: string }) =>
			c.submitThreadQuestionnaire(interactionId),
		),
		HostHalt: eff((c, { hostId }: { readonly hostId: string }) => c.haltHost(hostId)),
		AccountHalt: upd((c, { set }: { readonly set: boolean }) => {
			const ran = c.commands
				.command(set ? "app.hold-everything" : "app.resume-everything")
				?.run(INITIAL_COMMAND_CONTEXT);
			if (Effect.isEffect(ran)) runControllerEffect(c.controllerId, ran);
		}),
		MemoryForget: room(({ memoryId }: { readonly memoryId: string }) => ({
			kind: "memory",
			memoryId,
			action: "forget",
		})),
		DirectorySearch: ws((prev, { query }: { readonly query: string }) => ({
			...prev,
			directoryQuery: query,
		})),
		Inbox: room(
			({
				event,
			}: {
				readonly event: Extract<RoomIntent, { readonly kind: "inbox" }>["event"];
			}) => ({
				kind: "inbox",
				event,
			}),
		),
		RoomDrawerChange: room(({ open }: { readonly open: boolean }) => ({ kind: "drawer", open })),
		MemoryCorrect: room(({ memoryId }: { readonly memoryId: string }) => ({
			kind: "memory",
			memoryId,
			action: "edit",
		})),
		SpaceSqlChange: ws((prev, { sql }: { readonly sql: string }) =>
			prev.project.space !== undefined
				? { ...prev, project: { ...prev.project, space: { ...prev.project.space, sqlQuery: sql } } }
				: prev,
		),
		EventToggle: ws(
			(prev, { ruleId, enabled }: { readonly ruleId: string; readonly enabled: boolean }) => ({
				...prev,
				project: {
					...prev.project,
					events: prev.project.events.map((ev) => (ev.ruleId === ruleId ? { ...ev, enabled } : ev)),
				},
			}),
		),
		PairLinkChange: ws((prev, { link }: { readonly link: string }) => ({
			...prev,
			pair: { link },
		})),
		PairSubmit: eff((c, { link }: { readonly link: string }) => c.openPairingLink(link)),
		ProductTelemetryChange: eff((c, choice: Parameters<Ctrl["setProductTelemetry"]>[0]) =>
			c.setProductTelemetry(choice),
		),
		SettingsTheme: ($, { theme }) => {
			updateCtrl($.props.controllerId, (prev) => ({
				...prev,
				settings: {
					...editedSettings(prev.settings),
					themePreference: theme,
					theme: resolveTheme(theme, systemTheme()),
				},
			}));
			return $.evolve({ revision: $.model.revision + 1 });
		},
		SettingsFieldChange: ($, { field, value }) => {
			withCtrl($.props.controllerId, (ctrl) => {
				if (field === "toolSecretValue") ctrl.stageToolSecret(String(value));
				ctrl.updateWorkspace((prev) => applySettingsFieldChange(prev, field, value));
			});
			return $.evolve({ revision: $.model.revision + 1 });
		},
		SettingsSave: eff((c, { screenId }: { readonly screenId: string }) =>
			c.saveSettingsScreen(screenId as SettingsScreenId),
		),
		ViewerPlacementChange: upd(
			(
				c,
				{
					viewerId,
					placement,
				}: {
					readonly viewerId: string;
					readonly placement: Parameters<Ctrl["setViewerPlacement"]>[1];
				},
			) => c.setViewerPlacement(viewerId, placement),
		),
		ViewerClose: upd((c, { viewerId }: { readonly viewerId: string }) => c.closeViewer(viewerId)),
		PlanDecision: ws((prev, { decision }: { readonly decision: string }) =>
			prev.project.plan !== undefined
				? {
						...prev,
						project: {
							...prev.project,
							plan: { ...prev.project.plan, feedback: `Decision: ${decision}` },
						},
					}
				: prev,
		),
		Scroller: upd(
			(
				c,
				{
					threadId,
					change,
				}: { readonly threadId: string; readonly change: Parameters<Ctrl["updateScroller"]>[1] },
			) => c.updateScroller(threadId, change),
		),
		Noop: ($) => $.model,
		Workbench: upd((c, { payload }: { readonly payload: unknown }) =>
			c.dispatchWorkbenchAction(payload),
		),
		Elements: eff(
			(
				c,
				{
					threadId,
					event,
				}: { readonly threadId: string; readonly event: Parameters<typeof runElementsEvent>[2] },
			) => runElementsEvent(c, threadId, event),
		),
	},
	view: (h) => {
		const ctrl = controllerRegistry.get(h.props.controllerId);
		if (ctrl === undefined) {
			return h.div.attr("data-slot", "hudson-app-unmounted");
		}
		const snap = ctrl.getState();
		const noopMsg: AppRootMessage = AppRootMsg.Noop();
		const wb = (type: string, extra?: Record<string, unknown>) =>
			AppRootMsg.Workbench({ payload: { type, ...extra } });
		return HudsonAppShell(h, {
			layout: snap.layout,
			sidebarState: snap.sidebarState,
			inspectorSplit: snap.inspectorSplit,
			bottomSplit: snap.bottomSplit,
			history: snap.history,
			workspace: snap.workspace,
			theme: snap.theme,
			hydrated: snap.hydrated,
			paletteState: snap.paletteState,
			deploymentNotice: snap.deploymentNotice,
			viewerHost: ctrl.viewerHost,
			connectedViewers: snap.connectedViewers,
			instrumentation: ctrl.instrumentation,
			hostScreensRenderer: ctrl.getHostScreensRenderer(),
			roomExtrasRenderer: ctrl.getRoomExtrasRenderer(),
			callbacks: buildShellViewCallbacks(noopMsg),
			workbench: buildWorkbenchHooks(snap),
			deliverablesByThread: snap.deliverablesByThread,
			onOpenDeliverable: (chip, threadId) => wb("deliverable.open", { threadId, href: chip.href }),
			...(snap.placementUndo.length > 0
				? {
						placementUndo: {
							items: snap.placementUndo,
							expanded: snap.placementUndoExpanded,
							onUndo: (undoToken) => wb("undo.one", { undoToken }),
							onUndoAll: () => wb("undo.all"),
							onDismiss: (undoToken) => wb("undo.dismiss", { undoToken }),
							onExpire: () => wb("undo.expire"),
							onToggleExpand: () => wb("undo.expand"),
						},
					}
				: {}),
		});
	},
});
