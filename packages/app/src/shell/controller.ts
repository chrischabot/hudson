import {
	type AccountScopeKey,
	type DurableOutboxService,
	roomTranscriptEntries,
} from "@hudson/client";
import type { DeploymentNoticeState } from "@hudson/platform";
import {
	createConnectedViewerHost,
	createSidebarState,
	createSplitPanelState,
	type SidebarState,
	type SplitPanelState,
	type ThemeMode,
	ToastService,
} from "@hudson/ui";
import {
	createSplitThreadState,
	resolveRootLanding,
	SIDEBAR_OVERLAY_MAX_PX,
} from "@hudson/ui-logic";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
	acquireHudsonAppServices,
	appendLiveTailDelta,
	clearLiveTail,
	createHudsonAppLayer,
	createRowRenderInstrumentation,
	sanitizeHistorySnapshotForB1,
} from "../runtime.ts";
import { loadExecutiveScreen, onLazyChunkReady } from "../workspace-views/active-screen.ts";
import type { AppWorkspaceData } from "../workspace-views.ts";
import { createControllerAccountActions } from "./controller-account-actions.ts";
import { createControllerBrowser } from "./controller-browser.ts";
import { registerShellCommands } from "./controller-commands.ts";
import type { ShellControllerRuntime, ShellControllerState } from "./controller-context.ts";
import { createProductConsent } from "./controller-product-consent.ts";
import { createControllerScroller } from "./controller-scroller.ts";
import { createControllerThreadActions } from "./controller-thread-actions.ts";
import { createControllerViewers } from "./controller-viewers.ts";
import type { createControllerWorkbench } from "./controller-workbench.ts";
import { dockConfig, readLiveWindowViewportFacts, resolveDefaultWindow } from "./layout-helpers.ts";
import { DEFAULT_PALETTE_ITEMS } from "./palette.ts";
import { reconcileQueuedInputs } from "./queued-inputs.ts";
import { shouldHandlePlacementUndoKey } from "./rail.ts";
import {
	allocateControllerId,
	controllerPendingActions,
	controllerRegistry,
	runControllerEffect,
} from "./registry.ts";
import { createUniqueToken } from "./ssp-helpers.ts";
import type { CreateHudsonAppControllerOptions, HudsonAppController, RoomIntent } from "./types.ts";
import {
	defaultWorkspaceData,
	settingsFromDevicePrefs,
	whenBusyFor,
} from "./workspace-defaults.ts";

export function createHudsonAppController(
	options: CreateHudsonAppControllerOptions = {},
): Effect.Effect<HudsonAppController> {
	return Effect.gen(function* () {
		const controllerId = allocateControllerId();
		const scope: AccountScopeKey = options.scope ?? {
			accountId: "acct_default",
			principalId: "prin_owner",
		};
		const scopeKey = `${scope.accountId}:${scope.principalId}`;
		const atomRegistry = options.atomRegistry ?? AtomRegistry.make();
		const instrumentation = options.instrumentation ?? createRowRenderInstrumentation();
		const ssrMode = options.ssrMode ?? false;
		const controllerScope = yield* Scope.make();

		const explicitViewport = options.viewportFacts !== undefined;
		const defaultWin = !ssrMode ? resolveDefaultWindow(options.rootDocument) : null;
		const initialFacts = options.viewportFacts ?? readLiveWindowViewportFacts(defaultWin);
		const isEnrolled = () =>
			options.enrolled ??
			(options.outboxWire !== undefined ||
				options.hostQueryCall !== undefined ||
				Object.keys(options.workspace?.threads ?? {}).length > 0 ||
				(options.workspace?.directory?.threads.size ?? 0) > 0 ||
				(options.workspace?.hosts?.length ?? 0) > 0);
		const resolvedInitialHref =
			options.initialHref === "/" ||
			(options.initialHref === undefined && options.enrolled !== undefined)
				? resolveRootLanding(isEnrolled())
				: options.initialHref;
		const staticPaletteItems = options.paletteStaticItems ?? DEFAULT_PALETTE_ITEMS;
		const toasterContext = yield* Layer.buildWithScope(ToastService.layer, controllerScope);
		const toaster = Context.get(toasterContext, ToastService);
		const services = yield* acquireHudsonAppServices.pipe(
			Effect.provide(
				yield* Layer.buildWithScope(
					createHudsonAppLayer({
						scope,
						atomRegistry,
						ssrMode,
						viewportFacts: initialFacts,
						...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
						...(resolvedInitialHref !== undefined ? { initialHref: resolvedInitialHref } : {}),
						...(options.workspace?.activeThreadId
							? { initialThreadKey: options.workspace.activeThreadId }
							: {}),
						...(options.keyPlatform !== undefined ? { keyPlatform: options.keyPlatform } : {}),
						...(options.desktopSettingsModal !== undefined
							? { desktopSettingsModal: options.desktopSettingsModal }
							: {}),
						sidebarOpen:
							options.sidebarOpen ?? initialFacts.viewportWidthPx > SIDEBAR_OVERLAY_MAX_PX,
						sidebarPreferredWidthPx: options.sidebarPreferredWidthPx ?? 274,
						...(options.persistence !== undefined ? { persistence: options.persistence } : {}),
						...(options.persistenceMode !== undefined
							? { persistenceMode: options.persistenceMode }
							: {}),
						...(options.indexedDbName !== undefined
							? { indexedDbName: options.indexedDbName }
							: {}),
						...(options.indexedDB !== undefined ? { indexedDB: options.indexedDB } : {}),
						paletteStaticItems: staticPaletteItems,
						...(options.paletteSources !== undefined
							? { paletteSources: options.paletteSources }
							: {}),
						...(options.hostQueryCall !== undefined
							? { hostQueryCall: options.hostQueryCall }
							: {}),
						...(options.notificationSink !== undefined
							? { notificationSink: options.notificationSink }
							: {}),
						toaster,
						focusFacts: () => ({
							appFocused:
								defaultWin !== null &&
								defaultWin.document.visibilityState === "visible" &&
								defaultWin.document.hasFocus(),
							focusedThreadId: state.workspace.activeThreadId,
						}),
						...(options.leasePolicy !== undefined ? { leasePolicy: options.leasePolicy } : {}),
						...(options.platformLayer !== undefined
							? { platformLayer: options.platformLayer }
							: {}),
					}),
					controllerScope,
				).pipe(Effect.orDie),
			),
		);
		const { persistence, receipts, bootGate, history, shellLayout, panelDock, overlayStack } =
			services;
		const { commands, palette } = services;
		const saveComposerDraft = (threadId: string, text: string) =>
			Effect.gen(function* () {
				const draft = yield* SubscriptionRef.get(services.composer.draft);
				if (draft.threadKey !== threadId || draft.text === text) return;
				yield* services.composer.setText(text);
				if (text === "") yield* services.composer.flushDraft().pipe(Effect.ignore);
			});
		const fetchThreadPage = (
			hostId: string,
			threadId: string,
			range: { readonly startEntryId: number; readonly endEntryId: number },
		) =>
			services.hostQueries
				.fetch<{ readonly entries?: unknown }>(hostId, "thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					after: Math.max(0, range.startEntryId - 1),
					limit: Math.min(200, Math.max(1, range.endEntryId - range.startEntryId + 1)),
				})
				.pipe(
					Effect.map((page) => roomTranscriptEntries(page.entries, { missionReportsApart: true })),
				);
		const dispatchLock = Semaphore.makeUnsafe(1);
		const outbox: DurableOutboxService = {
			...services.outbox,
			dispatchOnce: (...args) =>
				services.outbox.dispatchOnce(...args).pipe(
					dispatchLock.withPermit,
					Effect.tap(() => runtime.refreshUiReceipts()),
				),
			observeReceipt: (evidence) =>
				services.outbox
					.observeReceipt(evidence)
					.pipe(Effect.tap(() => runtime.refreshUiReceipts())),
		};

		const canUseDom =
			!ssrMode &&
			(options.rootDocument !== undefined || typeof globalThis.document !== "undefined");
		const viewerHost = canUseDom
			? createConnectedViewerHost({
					rootDocument: options.rootDocument,
					hostId: `${controllerId}-viewers`,
				})
			: undefined;

		const theme: ThemeMode =
			options.theme ??
			(options.rootDocument?.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches
				? "dark"
				: "light");
		const layoutSnap = yield* SubscriptionRef.get(shellLayout.snapshot);
		const historySnap = yield* SubscriptionRef.get(history.snapshot);
		const paletteSnap = yield* SubscriptionRef.get(palette.state);
		const sidebarState: SidebarState = createSidebarState({
			open: layoutSnap.sidebar.open,
			viewportWidthPx: layoutSnap.facts.viewportWidthPx,
			committedWidthPx: options.sidebarPreferredWidthPx ?? 274,
		});
		const inspectorSplit: SplitPanelState = createSplitPanelState(
			380,
			layoutSnap.mainAvailableWidthPx,
			dockConfig(layoutSnap, "inspector"),
			true,
		);
		const bottomSplit: SplitPanelState = createSplitPanelState(
			200,
			layoutSnap.facts.viewportHeightPx,
			dockConfig(layoutSnap, "bottom"),
			true,
		);
		const defaults = defaultWorkspaceData(scopeKey, yield* Clock.currentTimeMillis);
		const prefs = yield* SubscriptionRef.get(services.devicePrefs.prefs);
		const deviceSettings = settingsFromDevicePrefs(prefs, theme);
		let initialWorkspace: AppWorkspaceData = {
			...defaults,
			...options.workspace,
			project: {
				...defaults.project,
				...options.workspace?.project,
				...(options.roomBinding ? { roomBinding: options.roomBinding } : {}),
			},
			settings: { ...defaults.settings, ...deviceSettings, ...options.workspace?.settings },
		};
		initialWorkspace = {
			...initialWorkspace,
			threads: Object.fromEntries(
				Object.entries(initialWorkspace.threads).map(([id, thread]) => [
					id,
					{ ...thread, composerWhenBusy: whenBusyFor(initialWorkspace.settings) },
				]),
			),
		};
		const savedDraft = yield* SubscriptionRef.get(services.composer.draft);
		const draftThread = initialWorkspace.threads[savedDraft.threadKey];
		if (savedDraft.text && draftThread !== undefined && !draftThread.composerDraft) {
			initialWorkspace = {
				...initialWorkspace,
				threads: {
					...initialWorkspace.threads,
					[savedDraft.threadKey]: { ...draftThread, composerDraft: savedDraft.text },
				},
			};
		}

		const state: ShellControllerState = {
			revision: 1,
			actionSeq: 0,
			hydrated: !ssrMode,
			layoutSnap,
			historySnap,
			paletteSnap,
			sidebarState,
			inspectorSplit,
			bottomSplit,
			workspace: initialWorkspace,
			deploymentNotice: { status: "idle", canReload: false },
			hostScreensRenderer: options.hostScreensRenderer,
			roomExtrasRenderer: options.roomExtrasRenderer,
			lastArchived: [],
			attachedWindow: null,
			attachedWindowCleanup: null,
			reconcilingPopstate: false,
			initialBrowserHistorySynced: false,
			stagedToolSecret: undefined,
			inspectorTab: "plan",
			splitThread: createSplitThreadState(),
			tabSearch: {
				open: false,
				mode: "tabs",
				query: "",
				selectedIndex: 0,
				recentlyClosed: [],
				files: [],
			},
			placementUndo: [],
			placementUndoExpanded: false,
			deliverablesByThread: new Map(),
			decisionDock: {
				folded: true,
				expandedId: null,
				loneLockApplied: false,
				revealedId: null,
				items: [],
			},
		};

		const stageDeparture = () => {
			const draft = Effect.runSync(services.composer.stampDeparture());
			const text = state.workspace.threads[draft.threadKey]?.composerDraft;
			if (text === undefined || (text === "" && draft.persistedRevision === 0)) return;
			const now = Effect.runSync(Clock.currentTimeMillis);
			services.departures.stageSync({
				store: "drafts",
				accountId: scope.accountId,
				principalId: scope.principalId,
				key: draft.threadKey,
				generation: draft.departureGeneration,
				stagedAt: now,
				rawBytes: JSON.stringify({
					accountId: scope.accountId,
					principalId: scope.principalId,
					threadKey: draft.threadKey,
					text,
					revision: draft.persistedRevision + 1,
					departureGeneration: draft.departureGeneration,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: "",
					updatedAt: now,
				}),
			});
		};

		const listeners = new Set<() => void>();
		const notify = () => {
			state.revision += 1;
			for (const listener of listeners) {
				listener();
			}
		};

		const liveTailIdentities = new Map<
			string,
			{
				readonly scopeKey: string;
				readonly threadId: string;
				readonly conversationId: string;
				readonly historyGeneration: number;
			}
		>();

		const flushOutbox = Effect.gen(function* () {
			const wire = options.outboxWire;
			if (wire === undefined) return;
			for (let pass = 0; pass < 8; pass += 1) {
				const result = yield* outbox.dispatchOnce(controllerId, wire);
				if (result.dispatched + result.applied === 0) return;
			}
		});

		const runtime: ShellControllerRuntime = {
			controllerId,
			scope,
			scopeKey,
			options,
			controllerScope,
			explicitViewport,
			defaultWin,
			staticPaletteItems,
			toasterContext,
			toaster,
			services,
			persistence,
			outbox,
			receipts,
			bootGate,
			history,
			shellLayout,
			panelDock,
			overlayStack,
			commands,
			palette,
			atomRegistry,
			instrumentation,
			viewerHost,
			state,
			connectedViewers: new Map(),
			inlineAnchorBounds: new Map(),
			closedViewerIds: new Set(),
			internalProjections: new Map(),
			threadRuns: new Map(),
			listeners,
			pendingPopstateTargets: [],
			pdfSubscriptions: new Map(),
			notify,
			nextIntentId: (prefix) => `${prefix}-${createUniqueToken()}`,
			isEnrolled,
			stageDeparture,
			fetchThreadPage,
			flushOutbox,
			saveComposerDraft,
			refreshUiReceipts: () => Effect.void,
			syncThreadViewersToHost: () => {},
			applyReconciledThreadRows: () => {},
			syncHistory: () => {},
			syncBrowserHistory: () => {},
			applyViewportFacts: () => Effect.succeed(state.layoutSnap),
			restoreFocusTarget: () => {},
			getController: () => controller,
		};

		const viewers = createControllerViewers(runtime);
		runtime.syncThreadViewersToHost = viewers.syncThreadViewersToHost;

		const scroller = createControllerScroller(runtime);
		runtime.applyReconciledThreadRows = scroller.applyReconciledThreadRows;

		const browser = createControllerBrowser(runtime);
		runtime.syncHistory = browser.syncHistory;
		runtime.syncBrowserHistory = browser.syncBrowserHistory;
		runtime.applyViewportFacts = browser.applyViewportFacts;
		runtime.restoreFocusTarget = browser.restoreFocusTarget;

		const threadActions = createControllerThreadActions(runtime);
		const accountActions = createControllerAccountActions(runtime);
		type Workbench = ReturnType<typeof createControllerWorkbench>;
		let workbenchInstance: Workbench | undefined;
		let workbenchPromise: Promise<Workbench> | undefined;
		const loadWorkbench = (): Promise<Workbench> => {
			if (workbenchInstance) return Promise.resolve(workbenchInstance);
			if (!workbenchPromise) {
				workbenchPromise = import("./controller-workbench.ts").then((m) => {
					workbenchInstance = m.createControllerWorkbench(runtime);
					return workbenchInstance;
				});
			}
			return workbenchPromise;
		};
		const withWorkbench = (fn: (wb: Workbench) => void): void => {
			if (workbenchInstance) fn(workbenchInstance);
			else void loadWorkbench().then(fn);
		};
		const runWorkbench = <A, E>(fn: (wb: Workbench) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
			workbenchInstance ? fn(workbenchInstance) : Effect.flatMap(Effect.promise(loadWorkbench), fn);
		runtime.refreshUiReceipts = accountActions.refreshUiReceipts;
		listeners.add(reconcileQueuedInputs(runtime));
		const unsubscribeLazyChunks = onLazyChunkReady(notify);
		const productConsent = createProductConsent(runtime);

		const controller: HudsonAppController = {
			controllerId,
			scope,
			atomRegistry,
			persistence,
			outbox,
			receipts,
			bootGate,
			history,
			shellLayout,
			panelDock,
			overlayStack,
			commands,
			palette,
			instrumentation,
			viewerHost,
			services,
			toasterLayer: Layer.succeedContext(toasterContext),
			getState: () => ({
				revision: state.revision,
				hydrated: state.hydrated,
				theme: state.workspace.settings.theme,
				layout: state.layoutSnap,
				sidebarState: state.sidebarState,
				inspectorSplit: state.inspectorSplit,
				bottomSplit: state.bottomSplit,
				history: state.historySnap,
				workspace: state.workspace,
				paletteState: state.paletteSnap,
				deploymentNotice: state.deploymentNotice,
				connectedViewers: Array.from(runtime.connectedViewers.values()),
				inspectorTab: state.inspectorTab,
				splitThread: state.splitThread,
				tabSearch: state.tabSearch,
				placementUndo: state.placementUndo,
				placementUndoExpanded: state.placementUndoExpanded,
				deliverablesByThread: state.workspace.deliverablesByThread ?? state.deliverablesByThread,
				decisionDock: state.decisionDock,
			}),
			subscribe: (listener) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			updateScroller: scroller.updateScroller,
			attachBrowserWindow: (win) => {
				const baseCleanup = browser.attachBrowserWindow(win);
				const undoController = new AbortController();
				win.addEventListener(
					"keydown",
					(ev) => {
						if (state.placementUndo.length === 0) return;
						if (!shouldHandlePlacementUndoKey(win.document, ev)) return;
						ev.preventDefault();
						runControllerEffect(
							controllerId,
							runWorkbench((wb) => wb.undoThreadPlacement()),
						);
					},
					{ signal: undoController.signal },
				);
				return () => {
					undoController.abort();
					baseCleanup();
				};
			},
			hydrateClient: () =>
				Effect.gen(function* () {
					yield* Effect.promise(() => loadExecutiveScreen());
					yield* bootGate.markClientHydrated();
					state.hydrated = true;
					notify();
				}),
			navigate: browser.navigate,
			redirect: browser.redirect,
			back: browser.back,
			forward: browser.forward,
			openSettings: browser.openSettings,
			closeSettings: browser.closeSettings,
			openCompactPanel: browser.openCompactPanel,
			closeCompactPanel: browser.closeCompactPanel,
			setViewport: browser.applyViewportFacts,
			setSidebarOpen: browser.setSidebarOpen,
			handleSidebarResizeKey: browser.handleSidebarResizeKey,
			resizeSplit: browser.resizeSplit,
			handleSplitKey: browser.handleSplitKey,
			openCommandPalette: browser.openCommandPalette,
			closeCommandPalette: browser.closeCommandPalette,
			setPaletteInput: browser.setPaletteInput,
			retryPaletteSource: browser.retryPaletteSource,
			attachMcpApp: viewers.attachMcpApp,
			attachTerminal: viewers.attachTerminal,
			setViewerPlacement: viewers.setViewerPlacement,
			closeViewer: viewers.closeViewer,
			appendStreamingToken: (threadId, delta, opts) => {
				// invariant(BP05-2.3/H2): streaming token appends mutate ONLY the keyed LiveTailAtomFamily member without triggering parent/settled-row re-renders
				const thread = state.workspace.threads[threadId];
				const identity = {
					scopeKey: state.workspace.scopeKey,
					threadId,
					conversationId: thread?.conversationId ?? "conv_1",
					historyGeneration: thread?.historyGeneration ?? 0,
				};
				liveTailIdentities.set(threadId, identity);
				return appendLiveTailDelta(atomRegistry, identity, delta, opts);
			},
			clearStreamingTail: (threadId) => {
				const thread = state.workspace.threads[threadId];
				const current = {
					scopeKey: state.workspace.scopeKey,
					threadId,
					conversationId: thread?.conversationId ?? "conv_1",
					historyGeneration: thread?.historyGeneration ?? 0,
				};
				const prior = liveTailIdentities.get(threadId);
				if (prior !== undefined) {
					liveTailIdentities.delete(threadId);
					clearLiveTail(atomRegistry, prior);
				}
				clearLiveTail(atomRegistry, current);
			},
			invalidateSettledRow: scroller.invalidateSettledRow,
			reconcileThreadRows: scroller.reconcileThreadRows,
			bindThreadProjection: scroller.bindThreadProjection,
			ingestThreadEntries: scroller.ingestThreadEntries,
			updateWorkspace: (updater) => {
				const next = updater(state.workspace);
				if (next === state.workspace) return;
				state.workspace = next;
				if (next.inbox.shown.length > 0 || state.decisionDock.items.length > 0)
					withWorkbench((wb) => wb.reconcileDock());
				viewers.syncThreadViewersToHost();
				notify();
				runControllerEffect(controllerId, productConsent.offerToNewHosts);
			},
			submitComposer: threadActions.submitComposer,
			saveComposerDraft,
			pageThread: threadActions.pageThread,
			runThreadAction: threadActions.runThreadAction,
			confirmThreadAction: threadActions.confirmThreadAction,
			renameThread: threadActions.renameThread,
			answerThreadApproval: threadActions.answerThreadApproval,
			handleTranscriptAction: threadActions.handleTranscriptAction,
			archiveThreads: threadActions.archiveThreads,
			submitQuestionnaire: accountActions.submitQuestionnaire,
			submitThreadQuestionnaire: accountActions.submitThreadQuestionnaire,
			submitFirstThreadDraft: accountActions.submitFirstThreadDraft,
			resolveFirstThreadOutcome: accountActions.resolveFirstThreadOutcome,
			openPairingLink: accountActions.openPairingLink,
			haltHost: accountActions.haltHost,
			haltAccount: accountActions.haltAccount,
			setProductTelemetry: productConsent.setProductTelemetry,
			saveSettingsScreen: accountActions.commitSettingsScreen,
			stageToolSecret: accountActions.stageToolSecret,
			dispatchWorkbenchAction: (payload) =>
				withWorkbench((wb) => {
					const out = wb.dispatchWorkbenchAction(payload);
					if (Effect.isEffect(out)) runControllerEffect(controllerId, out);
				}),
			createDebugThread: () => runWorkbench((wb) => wb.createDebugThread()),
			placeThreadWithUndo: (threadId, target) =>
				runWorkbench((wb) => wb.placeThreadWithUndo(threadId, target)),
			undoThreadPlacement: (undoToken) => runWorkbench((wb) => wb.undoThreadPlacement(undoToken)),
			roomIntents: yield* PubSub.unbounded<RoomIntent>(),
			rehydrateReceipts: (operationKind, targetKey) =>
				receipts.rehydrateModalReceipts(operationKind, targetKey),
			setDeploymentNotice: (notice: DeploymentNoticeState) => {
				state.deploymentNotice = notice;
				notify();
			},
			getHostScreensRenderer: () => state.hostScreensRenderer,
			setHostScreensRenderer: (renderer) => {
				state.hostScreensRenderer = renderer;
				notify();
				let disposed = false;
				return () => {
					if (disposed) return;
					disposed = true;
					if (state.hostScreensRenderer === renderer) {
						state.hostScreensRenderer = undefined;
						notify();
					}
				};
			},
			getRoomExtrasRenderer: () => state.roomExtrasRenderer,
			setRoomExtrasRenderer: (renderer) => {
				state.roomExtrasRenderer = renderer;
				notify();
				let disposed = false;
				return () => {
					if (disposed) return;
					disposed = true;
					if (state.roomExtrasRenderer === renderer) {
						state.roomExtrasRenderer = undefined;
						notify();
					}
				};
			},
			getSanitizedHistoryState: () => sanitizeHistorySnapshotForB1(state.historySnap),
			whenIdle: () =>
				Effect.promise(async () => {
					for (;;) {
						const pending = controllerPendingActions.get(controllerId);
						if (pending === undefined || pending.size === 0) {
							break;
						}
						await Promise.all(Array.from(pending));
					}
				}),
			dispose: () =>
				Effect.gen(function* () {
					yield* controller.whenIdle();
					state.attachedWindowCleanup?.();
					viewers.unregisterInlineAnchorSink?.();
					for (const subscription of runtime.pdfSubscriptions.values()) {
						subscription.unsubscribe();
					}
					runtime.pdfSubscriptions.clear();
					controllerRegistry.delete(controllerId);
					controllerPendingActions.delete(controllerId);
					viewerHost?.disposeAll();
					state.hostScreensRenderer = undefined;
					state.roomExtrasRenderer = undefined;
					unsubscribeLazyChunks();
					listeners.clear();
					liveTailIdentities.clear();
					runtime.internalProjections.clear();
					yield* Scope.close(controllerScope, Exit.void);
				}),
		};

		viewers.syncThreadViewersToHost();

		if (defaultWin !== null) {
			controller.attachBrowserWindow(defaultWin);
		}

		if (options.viewportPlatform !== undefined) {
			yield* Stream.runForEach(SubscriptionRef.changes(options.viewportPlatform.facts), (facts) =>
				browser
					.applyViewportFacts({
						viewportWidthPx: facts.widthPx,
						viewportHeightPx: facts.heightPx,
						mainWidthPx: facts.mainWidthPx,
						coarsePointer: facts.coarsePointer,
						keyboardInsetPx: facts.keyboardInsetPx,
						safeAreaTopPx: facts.safeAreaInsets.top,
						safeAreaBottomPx: facts.safeAreaInsets.bottom,
						safeAreaLeftPx: facts.safeAreaInsets.left,
						safeAreaRightPx: facts.safeAreaInsets.right,
						reducedMotion: facts.reducedMotion,
					})
					.pipe(Effect.asVoid),
			).pipe(Effect.forkIn(controllerScope));
		}

		if (options.threadProjections !== undefined) {
			for (const [threadId, source] of Object.entries(options.threadProjections)) {
				yield* scroller.bindThreadProjection(threadId, source);
			}
		}

		registerShellCommands(runtime);
		controllerRegistry.set(controllerId, controller);
		return controller;
	});
}
