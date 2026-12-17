import * as Html from "@effect/ui/html/Html";
import type { ThemeMode } from "@hudson/ui";
import { INITIAL_COMMAND_CONTEXT, type SettingsScreenId } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { runElementsEvent } from "../elements-actions.ts";
import type { ThreadActionKind } from "../workspace-views.ts";
import { paletteFocusReturns } from "./palette.ts";
import { controllerRegistry, runControllerEffect } from "./registry.ts";
import {
	applyPdfViewChange,
	applyQuestionnaireAnswer,
	applyQuestionnaireStep,
	applySettingsFieldChange,
	applyToolDisclosure,
	buildShellViewCallbacks,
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

const publishRoomIntent = (controllerId: string, intent: RoomIntent) => {
	const ctrl = controllerRegistry.get(controllerId);
	if (ctrl !== undefined) Effect.runSync(PubSub.publish(ctrl.roomIntents, intent));
};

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
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.navigate(href));
			}
			return $.model;
		},
		OpenSettings: ($, { screenId, triggerId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.openSettings(screenId, triggerId));
			}
			return $.model;
		},
		CloseSettings: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.closeSettings());
			}
			return $.model;
		},
		OpenSessionDetails: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl) {
				if (ctrl.getState().layout.inspectorPlacement === "docked")
					ctrl.handleSplitKey("inspector", "Enter");
				else runControllerEffect(ctrl.controllerId, ctrl.openCompactPanel("inspector"));
			}
			return $.model;
		},
		CloseCompactPanel: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.closeCompactPanel());
			}
			return $.model;
		},
		ToggleSidebar: ($, { open }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.setSidebarOpen(open));
			}
			return $.model;
		},
		SidebarResizeKey: ($, { key }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.handleSidebarResizeKey(key);
			return $.model;
		},
		SplitDrag: ($, { region, size, container }) => {
			controllerRegistry.get($.props.controllerId)?.resizeSplit(region, size, container);
			return $.model;
		},
		SplitKey: ($, { region, key }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.handleSplitKey(region, key);
			return $.model;
		},
		OpenPalette: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.openCommandPalette());
			}
			return $.model;
		},
		ClosePalette: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				if (ctrl.getState().sidebarState.mode === "overlay" && typeof document !== "undefined") {
					paletteFocusReturns.add(document);
				}
				runControllerEffect(ctrl.controllerId, ctrl.closeCommandPalette());
			}
			return $.model;
		},
		PaletteInput: ($, { input }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.setPaletteInput(input));
			}
			return $.model;
		},
		PaletteSelect: ($, { value }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, executePaletteSelection(ctrl, value));
			}
			return $.model;
		},
		PaletteRetry: ($, { sourceName }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.retryPaletteSource(sourceName));
			}
			return $.model;
		},
		SelectDirectoryRow: ($, { threadId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const next = new Set(prev.selectedThreadIds);
				if (next.has(threadId)) next.delete(threadId);
				else next.add(threadId);
				return { ...prev, selectedThreadIds: next };
			});
			return $.model;
		},
		BulkArchive: ($, { threadIds }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.archiveThreads(threadIds, true));
			return $.model;
		},
		UndoArchive: ($) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.archiveThreads([], false));
			return $.model;
		},
		ThreadActionConfirm: ($, { threadId, confirmed }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.confirmThreadAction(threadId, confirmed));
			return $.model;
		},
		ThreadRename: ($, { threadId, title }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.renameThread(threadId, title));
			return $.model;
		},
		ThreadApproval: ($, { threadId, interactionId, decision }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(
					ctrl.controllerId,
					ctrl.answerThreadApproval(threadId, interactionId, decision),
				);
			return $.model;
		},
		ThreadAction: ($, { threadId, action }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(
					ctrl.controllerId,
					ctrl.runThreadAction(threadId, action as ThreadActionKind),
				);
			}
			return $.model;
		},
		TranscriptAction: ($, { threadId, action }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.handleTranscriptAction(threadId, action));
			}
			return $.model;
		},
		ComposerChange: ($, { threadId, value, caret }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.saveComposerDraft(threadId, value));
			ctrl?.updateWorkspace((prev) => {
				const existing =
					prev.threads[threadId] ??
					(threadId === "_new_"
						? createThreadViewData({
								threadId: "_new_",
								hostId: prev.settings.hostId,
								title: "Start a new thread",
								rows: [],
								composerDraft: value,
								composerWhenBusy: whenBusyFor(prev.settings),
							})
						: undefined);
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: {
							...existing,
							composerDraft: value,
							composerCaret: caret,
							composerCompletionIndex: 0,
						},
					},
				};
			});
			return $.model;
		},
		ComposerSubmit: ($, { threadId, whenBusy }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.submitComposer(threadId, whenBusy));
			}
			return $.model;
		},
		ComposerStop: ($, { threadId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.runThreadAction(threadId, "interrupt"));
			}
			return $.model;
		},
		ComposerWhenBusy: ($, { threadId, mode }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const existing =
					prev.threads[threadId] ??
					(threadId === "_new_"
						? createThreadViewData({
								threadId: "_new_",
								hostId: prev.settings.hostId,
								title: "Start a new thread",
								rows: [],
								composerWhenBusy: mode,
							})
						: undefined);
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, composerWhenBusy: mode },
					},
				};
			});
			return $.model;
		},
		ChangeDiffMode: ($, { threadId, viewerId, mode }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const thread = prev.threads[threadId];
				const viewer = thread?.activeViewer;
				if (thread === undefined || viewer?.kind !== "diff" || viewer.viewerId !== viewerId)
					return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...thread, activeViewer: { ...viewer, mode } },
					},
				};
			});
			return $.model;
		},
		ChangePdfView: ($, { threadId, viewerId, change }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) => applyPdfViewChange(prev, threadId, viewerId, change));
			return $.model;
		},
		ToggleToolDisclosure: ($, { threadId, key, kind }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) => applyToolDisclosure(prev, threadId, key, kind));
			return $.model;
		},
		ThreadSearchChange: ($, { threadId, query }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, searchQuery: query, searchActiveIndex: 0 },
					},
				};
			});
			return $.model;
		},
		ThreadSearchStep: ($, { threadId, direction }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined || existing.searchHits.length === 0) return prev;
				const len = existing.searchHits.length;
				const nextIdx =
					direction === "next"
						? (existing.searchActiveIndex + 1) % len
						: (existing.searchActiveIndex - 1 + len) % len;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, searchActiveIndex: nextIdx },
					},
				};
			});
			return $.model;
		},
		DismissToast: ($, { id }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.services.notifications.dismissToast(id));
			return $.model;
		},
		PageThread: ($, { threadId, direction }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.pageThread(threadId, direction));
			return $.model;
		},
		ThreadSearchClose: ($, { threadId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => {
				const existing = prev.threads[threadId];
				if (existing === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						[threadId]: { ...existing, searchOpen: false },
					},
				};
			});
			return $.model;
		},
		QuestionnaireSingle: ($, { interactionId, questionId, value }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) =>
					applyQuestionnaireAnswer(prev, interactionId, questionId, { single: value }),
				);
			return $.model;
		},
		QuestionnaireMulti: ($, { interactionId, questionId, values }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) =>
					applyQuestionnaireAnswer(prev, interactionId, questionId, { multi: [...values] }),
				);
			return $.model;
		},
		QuestionnaireText: ($, { interactionId, questionId, value }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) =>
					applyQuestionnaireAnswer(prev, interactionId, questionId, { text: value }),
				);
			return $.model;
		},
		QuestionnaireStep: ($, { interactionId, delta }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) => applyQuestionnaireStep(prev, interactionId, delta));
			return $.model;
		},
		QuestionnaireSubmit: ($, { interactionId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(ctrl.controllerId, ctrl.submitThreadQuestionnaire(interactionId));
			}
			return $.model;
		},
		HostHalt: ($, { hostId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) runControllerEffect(ctrl.controllerId, ctrl.haltHost(hostId));
			return $.model;
		},
		AccountHalt: ($, { set }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			const ran = ctrl?.commands
				.command(set ? "app.hold-everything" : "app.resume-everything")
				?.run(INITIAL_COMMAND_CONTEXT);
			if (ctrl !== undefined && Effect.isEffect(ran)) runControllerEffect(ctrl.controllerId, ran);
			return $.model;
		},
		MemoryForget: ($, { memoryId }) => {
			publishRoomIntent($.props.controllerId, { kind: "memory", memoryId, action: "forget" });
			return $.model;
		},
		DirectorySearch: ($, { query }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => ({ ...prev, directoryQuery: query }));
			return $.model;
		},
		Inbox: ($, { event }) => {
			publishRoomIntent($.props.controllerId, { kind: "inbox", event });
			return $.model;
		},
		RoomDrawerChange: ($, { open }) => {
			publishRoomIntent($.props.controllerId, { kind: "drawer", open });
			return $.model;
		},
		MemoryCorrect: ($, { memoryId }) => {
			publishRoomIntent($.props.controllerId, { kind: "memory", memoryId, action: "edit" });
			return $.model;
		},
		SpaceSqlChange: ($, { sql }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) =>
				prev.project.space !== undefined
					? {
							...prev,
							project: {
								...prev.project,
								space: { ...prev.project.space, sqlQuery: sql },
							},
						}
					: prev,
			);
			return $.model;
		},
		EventToggle: ($, { ruleId, enabled }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => ({
				...prev,
				project: {
					...prev.project,
					events: prev.project.events.map((ev) => (ev.ruleId === ruleId ? { ...ev, enabled } : ev)),
				},
			}));
			return $.model;
		},
		PairLinkChange: ($, { link }) => {
			controllerRegistry
				.get($.props.controllerId)
				?.updateWorkspace((prev) => ({ ...prev, pair: { link } }));
			return $.model;
		},
		PairSubmit: ($, { link }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) runControllerEffect(ctrl.controllerId, ctrl.openPairingLink(link));
			return $.model;
		},
		ProductTelemetryChange: ($, choice) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, ctrl.setProductTelemetry(choice));
			return $.model;
		},
		SettingsTheme: ($, { theme }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) => ({
				...prev,
				settings: {
					...editedSettings(prev.settings),
					themePreference: theme,
					theme: resolveTheme(theme, systemTheme()),
				},
			}));
			return $.model;
		},
		SettingsFieldChange: ($, { field, value }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (field === "toolSecretValue") ctrl?.stageToolSecret(String(value));
			ctrl?.updateWorkspace((prev) => applySettingsFieldChange(prev, field, value));
			return $.model;
		},
		SettingsSave: ($, { screenId }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined) {
				runControllerEffect(
					ctrl.controllerId,
					ctrl.saveSettingsScreen(screenId as SettingsScreenId),
				);
			}
			return $.model;
		},
		ViewerPlacementChange: ($, { viewerId, placement }) => {
			controllerRegistry.get($.props.controllerId)?.setViewerPlacement(viewerId, placement);
			return $.model;
		},
		ViewerClose: ($, { viewerId }) => {
			controllerRegistry.get($.props.controllerId)?.closeViewer(viewerId);
			return $.model;
		},
		PlanDecision: ($, { decision }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			ctrl?.updateWorkspace((prev) =>
				prev.project.plan !== undefined
					? {
							...prev,
							project: {
								...prev.project,
								plan: { ...prev.project.plan, feedback: `Decision: ${decision}` },
							},
						}
					: prev,
			);
			return $.model;
		},
		Scroller: ($, { threadId, change }) => {
			controllerRegistry.get($.props.controllerId)?.updateScroller(threadId, change);
			return $.model;
		},
		Noop: ($) => $.model,
		Elements: ($, { threadId, event }) => {
			const ctrl = controllerRegistry.get($.props.controllerId);
			if (ctrl !== undefined)
				runControllerEffect(ctrl.controllerId, runElementsEvent(ctrl, threadId, event));
			return $.model;
		},
	},
	view: (h) => {
		const ctrl = controllerRegistry.get(h.props.controllerId);
		if (ctrl === undefined) {
			return h.div.attr("data-slot", "hudson-app-unmounted");
		}
		const snap = ctrl.getState();
		const noopMsg: AppRootMessage = AppRootMsg.Noop();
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
		});
	},
});
