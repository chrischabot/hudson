import {
	commitSplitUserResize,
	createSidebarState,
	handleSidebarResizeKeydown,
	handleSplitKeydown,
	reconcileSidebarViewport,
	reconcileSplitViewport,
} from "@hudson/ui";
import {
	type CommandContext,
	type HostHistorySnapshot,
	type HostKeyEvent,
	type HostViewportFacts,
	type PanelRegion,
	resolveRootLanding,
	type SettingsScreenId,
	type ShellLayoutSnapshot,
} from "@hudson/ui-logic";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { sanitizeHistoryEntryStateForB1 } from "../runtime.ts";
import { resolveWorkspaceRoute } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { dockConfig, readLiveWindowViewportFacts } from "./layout-helpers.ts";
import { runControllerEffect } from "./registry.ts";
import { resolveTheme } from "./workspace-defaults.ts";

const POPSTATE_GRACE_MS = 150;

export function createControllerBrowser(runtime: ShellControllerRuntime) {
	const {
		controllerId,
		options,
		controllerScope,
		explicitViewport,
		staticPaletteItems,
		history,
		shellLayout,
		commands,
		palette,
		state,
		pendingPopstateTargets,
		notify,
		isEnrolled,
		stageDeparture,
	} = runtime;

	const clearPendingPopstateTarget = (index: number) => {
		const removed = pendingPopstateTargets.splice(index, 1)[0];
		if (removed?.fiber !== undefined) {
			void Effect.runFork(Fiber.interrupt(removed.fiber));
		}
	};

	const clearPendingPopstateTargets = () => {
		while (pendingPopstateTargets.length > 0) {
			clearPendingPopstateTarget(0);
		}
	};

	const pruneExpiredPopstateTargets = (now: number) => {
		for (let i = pendingPopstateTargets.length - 1; i >= 0; i -= 1) {
			if ((pendingPopstateTargets[i]?.expiresAt ?? 0) <= now) {
				clearPendingPopstateTarget(i);
			}
		}
	};

	const syncBrowserHistory = (
		action: "push" | "replace" | "go",
		next: HostHistorySnapshot,
		delta = 0,
	) => {
		if (options.syncBrowserHistory === false) return;
		if (state.reconcilingPopstate || state.attachedWindow === null) return;
		const browserHistory = state.attachedWindow.history;
		if (browserHistory === undefined || browserHistory === null) return;
		const now = Effect.runSync(Clock.currentTimeMillis);
		pruneExpiredPopstateTargets(now);
		const sanitizedState = sanitizeHistoryEntryStateForB1(next.current.state);
		try {
			if (action === "push" && typeof browserHistory.pushState === "function") {
				browserHistory.pushState(sanitizedState, "", next.current.href);
			} else if (action === "replace" && typeof browserHistory.replaceState === "function") {
				browserHistory.replaceState(sanitizedState, "", next.current.href);
			} else if (action === "go") {
				const canGo =
					(delta === -1 && typeof browserHistory.back === "function") ||
					(delta === 1 && typeof browserHistory.forward === "function") ||
					(delta !== 0 && typeof browserHistory.go === "function");
				if (canGo) {
					const expected: (typeof pendingPopstateTargets)[number] = {
						entryKey: next.current.state.entryKey,
						href: next.current.href,
						expiresAt: now + POPSTATE_GRACE_MS,
					};
					expected.fiber = Effect.runSync(
						Effect.sleep(`${POPSTATE_GRACE_MS} millis`).pipe(
							Effect.andThen(
								Effect.sync(() => {
									const idx = pendingPopstateTargets.indexOf(expected);
									if (idx >= 0) pendingPopstateTargets.splice(idx, 1);
								}),
							),
							Effect.forkIn(controllerScope),
						),
					);
					pendingPopstateTargets.push(expected);
					try {
						if (delta === -1 && typeof browserHistory.back === "function") {
							browserHistory.back();
						} else if (delta === 1 && typeof browserHistory.forward === "function") {
							browserHistory.forward();
						} else if (delta !== 0 && typeof browserHistory.go === "function") {
							browserHistory.go(delta);
						}
					} catch (error) {
						const idx = pendingPopstateTargets.indexOf(expected);
						if (idx >= 0) clearPendingPopstateTarget(idx);
						throw error;
					}
				}
			}
		} catch {}
	};

	const syncHistory = (next: HostHistorySnapshot) => {
		state.historySnap = next;
		const resolved = resolveWorkspaceRoute(next.current.parsed);
		if (resolved.kind === "thread") {
			state.workspace = { ...state.workspace, activeThreadId: resolved.threadId };
		} else if (resolved.kind === "settings") {
			state.workspace = {
				...state.workspace,
				settings: { ...state.workspace.settings, activeScreen: resolved.screenId },
			};
		}
		notify();
	};

	const applyViewportFacts = (
		patch: Partial<HostViewportFacts>,
	): Effect.Effect<ShellLayoutSnapshot> =>
		Effect.gen(function* () {
			const merged: HostViewportFacts = {
				...state.layoutSnap.facts,
				...patch,
			};
			state.layoutSnap = yield* shellLayout.updateViewport(merged);
			state.sidebarState = reconcileSidebarViewport(
				state.sidebarState,
				state.layoutSnap.facts.viewportWidthPx,
			);
			if (state.sidebarState.open !== state.layoutSnap.sidebar.open)
				state.layoutSnap = yield* shellLayout.setSidebarOpen(state.sidebarState.open);
			state.inspectorSplit = reconcileSplitViewport(
				state.inspectorSplit,
				state.layoutSnap.mainAvailableWidthPx,
				dockConfig(state.layoutSnap, "inspector"),
			);
			state.bottomSplit = reconcileSplitViewport(
				state.bottomSplit,
				state.layoutSnap.facts.viewportHeightPx,
				dockConfig(state.layoutSnap, "bottom"),
			);
			notify();
			return state.layoutSnap;
		});

	const restoreFocusTarget = (focusTargetId: string) => {
		const doc =
			state.attachedWindow?.document ??
			options.rootDocument ??
			(typeof globalThis.document !== "undefined" ? globalThis.document : null);
		if (doc === null) return;
		const focusNow = () => {
			const target = doc.getElementById(focusTargetId) ?? doc.getElementById("main");
			if (target?.isConnected) {
				target.focus();
			}
		};
		focusNow();
		queueMicrotask(() => {
			if (!state.historySnap.settingsOpen) {
				focusNow();
			}
		});
	};

	const attachBrowserWindow = (win: Window): (() => void) => {
		if (state.attachedWindow === win && state.attachedWindowCleanup !== null) {
			return () => {};
		}
		state.attachedWindowCleanup?.();
		state.attachedWindow = win;
		state.workspace = {
			...state.workspace,
			settings: {
				...state.workspace.settings,
				shortcuts: {
					platform: commands.platform,
					surface: options.desktopSettingsModal === true ? "desktop" : "web",
				},
			},
		};
		const abort = new AbortController();

		if (
			options.syncBrowserHistory !== false &&
			!state.initialBrowserHistorySynced &&
			win.history !== undefined
		) {
			state.initialBrowserHistorySynced = true;
			try {
				win.history.replaceState(
					sanitizeHistoryEntryStateForB1(state.historySnap.current.state),
					"",
					state.historySnap.current.href,
				);
			} catch {}
		}

		if (!explicitViewport && typeof win.innerWidth === "number" && win.innerWidth > 0) {
			const liveFacts = readLiveWindowViewportFacts(win);
			if (
				liveFacts.viewportWidthPx !== state.layoutSnap.facts.viewportWidthPx ||
				liveFacts.viewportHeightPx !== state.layoutSnap.facts.viewportHeightPx
			) {
				Effect.runSync(applyViewportFacts(liveFacts));
			}
		}

		const onPopState = (event: PopStateEvent) => {
			if (state.reconcilingPopstate) return;
			const rawState = (event.state ?? win.history?.state) as {
				readonly entryKey?: unknown;
				readonly index?: unknown;
			} | null;
			const locHref =
				win.location !== undefined
					? `${win.location.pathname}${win.location.search}${win.location.hash}`
					: "";
			pruneExpiredPopstateTargets(Effect.runSync(Clock.currentTimeMillis));
			if (pendingPopstateTargets.length > 0) {
				const idx = pendingPopstateTargets.findIndex((entry) =>
					rawState !== null && typeof rawState === "object" && typeof rawState.entryKey === "string"
						? entry.entryKey === rawState.entryKey
						: entry.href === locHref,
				);
				if (idx >= 0) {
					for (let i = 0; i <= idx; i += 1) {
						clearPendingPopstateTarget(0);
					}
					return;
				}
				clearPendingPopstateTargets();
			}
			let targetIdx = -1;
			if (rawState !== null && typeof rawState === "object") {
				if (typeof rawState.entryKey === "string") {
					targetIdx = state.historySnap.entries.findIndex(
						(entry) => entry.state.entryKey === rawState.entryKey,
					);
				}
				if (
					targetIdx < 0 &&
					typeof rawState.index === "number" &&
					Number.isSafeInteger(rawState.index) &&
					rawState.index >= 0 &&
					rawState.index < state.historySnap.entries.length
				) {
					targetIdx = rawState.index;
				}
			}
			if (targetIdx < 0 && locHref.length > 0) {
				for (let i = state.historySnap.entries.length - 1; i >= 0; i -= 1) {
					if (state.historySnap.entries[i]?.href === locHref) {
						targetIdx = i;
						break;
					}
				}
			}
			if (targetIdx >= 0 && targetIdx !== state.historySnap.index) {
				state.reconcilingPopstate = true;
				try {
					const next = Effect.runSync(history.go(targetIdx - state.historySnap.index));
					syncHistory(next);
				} finally {
					state.reconcilingPopstate = false;
				}
				return;
			}
			if (targetIdx < 0 && locHref.length > 0 && locHref !== state.historySnap.current.href) {
				state.reconcilingPopstate = true;
				try {
					const next = Effect.runSync(history.replace(locHref));
					syncHistory(next);
				} finally {
					state.reconcilingPopstate = false;
				}
			}
		};

		const onResize = () => {
			if (typeof win.innerWidth !== "number" || win.innerWidth <= 0) return;
			const widthPx = Math.round(win.innerWidth);
			const heightPx =
				typeof win.innerHeight === "number" && win.innerHeight > 0
					? Math.round(win.innerHeight)
					: state.layoutSnap.facts.viewportHeightPx;
			const coarsePointer =
				(typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)")?.matches) ||
				widthPx < 768;
			Effect.runSync(
				applyViewportFacts({
					viewportWidthPx: widthPx,
					viewportHeightPx: heightPx,
					mainWidthPx: widthPx,
					coarsePointer,
				}),
			);
		};

		const onKeyDown = (event: KeyboardEvent) => {
			const isAltGraph =
				event.key === "AltGraph" ||
				(event.getModifierState?.("AltGraph") === true && event.ctrlKey && !event.metaKey);
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || isAltGraph) {
				commands.clearPendingPrefix();
				return;
			}
			const ctrl = runtime.getController();
			const doc = win.document;
			const target = (
				event.target !== null && typeof (event.target as Element).closest === "function"
					? event.target
					: doc.activeElement
			) as HTMLElement | null;
			const tag = target?.tagName?.toUpperCase() ?? "";
			const isEditable =
				tag === "INPUT" ||
				tag === "TEXTAREA" ||
				tag === "SELECT" ||
				target?.isContentEditable === true;
			const composerFocus = Boolean(target?.closest?.('[data-slot="composer"]'));
			const screen = resolveWorkspaceRoute(
				state.historySnap.settingsOpen
					? state.historySnap.background.parsed
					: state.historySnap.current.parsed,
			);
			const activeThreadId = screen.kind === "thread" ? screen.threadId : null;
			const activeThread = activeThreadId ? state.workspace.threads[activeThreadId] : undefined;
			if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
				if (activeThread?.searchOpen) {
					event.preventDefault();
					commands.clearPendingPrefix();
					ctrl.updateWorkspace((prev) => {
						const cur = activeThreadId ? prev.threads[activeThreadId] : undefined;
						if (!cur || !activeThreadId) return prev;
						return {
							...prev,
							threads: { ...prev.threads, [activeThreadId]: { ...cur, searchOpen: false } },
						};
					});
					return;
				}
				if (activeThread?.pendingAction !== undefined && activeThreadId) {
					event.preventDefault();
					commands.clearPendingPrefix();
					runControllerEffect(controllerId, ctrl.confirmThreadAction(activeThreadId, false));
					return;
				}
				if (state.paletteSnap.open) {
					event.preventDefault();
					commands.clearPendingPrefix();
					runControllerEffect(controllerId, ctrl.closeCommandPalette());
					return;
				}
				if (state.historySnap.settingsOpen) {
					event.preventDefault();
					commands.clearPendingPrefix();
					runControllerEffect(controllerId, ctrl.closeSettings());
					return;
				}
				if (state.historySnap.compactPanelOpen) {
					event.preventDefault();
					commands.clearPendingPrefix();
					runControllerEffect(controllerId, ctrl.closeCompactPanel());
					return;
				}
			}
			const overlayOpen =
				state.paletteSnap.open ||
				state.historySnap.settingsOpen ||
				state.historySnap.compactPanelOpen;
			const ctx: CommandContext = {
				inputFocus: isEditable,
				composerFocus,
				composerEmpty: (activeThread?.composerDraft ?? "").length === 0,
				listFocus: Boolean(
					target?.closest?.('[data-slot="sidebar"],[role="listbox"],[role="tree"]'),
				),
				dockFocus: Boolean(
					target?.closest?.('[data-slot="thread-questionnaire-host"],[data-slot="bottom-dock"]'),
				),
				overlayOpen,
				threadOpen: activeThreadId !== null && activeThreadId !== "_new_",
				threadRunning: activeThread?.running === true,
				inspectorOpen: !state.inspectorSplit.collapsed || state.historySnap.compactPanelOpen,
				projectOpen: screen.kind === "projects" && screen.projectId !== undefined,
				"surface.desktop": options.desktopSettingsModal === true,
				"surface.web": options.desktopSettingsModal !== true,
				"class.compact": state.layoutSnap.widthClass === "compact",
			};
			const hasModifierOrFn =
				event.metaKey || event.ctrlKey || event.altKey || /^F\d+$/u.test(event.key);
			const hostEvent: HostKeyEvent = {
				key: event.key,
				code: event.code,
				metaKey: event.metaKey,
				ctrlKey: event.ctrlKey,
				altKey: event.altKey,
				shiftKey: event.shiftKey,
				repeat: event.repeat,
				isComposing: event.isComposing,
				keyCode: event.keyCode,
				defaultPrevented: event.defaultPrevented,
				editableTarget: isEditable,
				targetId: target?.id || target?.getAttribute("data-slot") || tag,
			};
			const nowMs = Effect.runSync(Clock.currentTimeMillis);
			let outcome = commands.dispatchKeyEvent(
				hostEvent,
				ctx,
				nowMs,
				isEditable && !hasModifierOrFn,
			);
			if (
				outcome.kind === "unmatched" &&
				!event.altKey &&
				event.metaKey !== event.ctrlKey &&
				options.desktopSettingsModal !== true
			) {
				outcome = commands.dispatchKeyEvent(
					{
						...hostEvent,
						metaKey: commands.platform === "mac",
						ctrlKey: commands.platform !== "mac",
					},
					ctx,
					nowMs,
					isEditable && !hasModifierOrFn,
				);
			}
			if (outcome.kind === "prefix_pending") {
				event.preventDefault();
				return;
			}
			if (outcome.kind === "matched") {
				const cmd = commands.command(outcome.commandId);
				if (!cmd) return;
				event.preventDefault();
				const res = cmd.run(ctx);
				if (Effect.isEffect(res)) runControllerEffect(controllerId, res);
			}
		};

		win.addEventListener("keydown", onKeyDown, { signal: abort.signal });
		win.addEventListener("pagehide", stageDeparture, { signal: abort.signal });
		win.document?.addEventListener(
			"visibilitychange",
			() => {
				if (win.document.visibilityState === "hidden") stageDeparture();
			},
			{ signal: abort.signal },
		);
		win.addEventListener("popstate", onPopState, { signal: abort.signal });
		win.addEventListener("resize", onResize, { signal: abort.signal });
		const darkScheme =
			typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
		darkScheme?.addEventListener?.(
			"change",
			() =>
				runtime.getController()?.updateWorkspace((prev) =>
					prev.settings.themePreference === "system"
						? {
								...prev,
								settings: {
									...prev.settings,
									theme: resolveTheme("system", darkScheme.matches ? "dark" : "light"),
								},
							}
						: prev,
				),
			{ signal: abort.signal },
		);
		win.visualViewport?.addEventListener?.("resize", onResize, { signal: abort.signal });

		const cleanup = () => {
			abort.abort();
			clearPendingPopstateTargets();
			if (state.attachedWindow === win) {
				state.attachedWindow = null;
				state.attachedWindowCleanup = null;
			}
		};
		state.attachedWindowCleanup = cleanup;
		return cleanup;
	};

	const setSidebarOpen = (open: boolean) =>
		Effect.gen(function* () {
			state.layoutSnap = yield* shellLayout.setSidebarOpen(open);
			state.sidebarState = createSidebarState({
				open,
				viewportWidthPx: state.layoutSnap.facts.viewportWidthPx,
				committedWidthPx: state.sidebarState.committedWidthPx,
			});
			state.inspectorSplit = reconcileSplitViewport(
				state.inspectorSplit,
				state.layoutSnap.mainAvailableWidthPx,
				dockConfig(state.layoutSnap, "inspector"),
			);
			notify();
		});

	return {
		syncBrowserHistory,
		syncHistory,
		applyViewportFacts,
		attachBrowserWindow,
		restoreFocusTarget,
		navigate: (href: string, triggerId?: string | null) =>
			Effect.gen(function* () {
				const targetHref = href === "/" ? resolveRootLanding(isEnrolled()) : href;
				if (state.sidebarState.open && state.sidebarState.mode !== "reserved")
					yield* setSidebarOpen(false);
				const next = yield* history.push(targetHref, {
					...(triggerId !== undefined ? { triggerId } : {}),
				});
				yield* runtime.receipts.setForeground({
					windowId: options.windowId ?? "win-1",
					routeHref: next.current.parsed.pathname,
					draftRevision: 0,
				});
				syncBrowserHistory("push", next);
				syncHistory(next);
				return next;
			}),
		redirect: (href: string) =>
			Effect.gen(function* () {
				const next = yield* history.replace(href);
				syncBrowserHistory("replace", next);
				syncHistory(next);
				return next;
			}),
		back: () =>
			Effect.gen(function* () {
				const prevIndex = state.historySnap.index;
				const next = yield* history.back();
				syncHistory(next);
				if (next.index !== prevIndex) {
					syncBrowserHistory("go", next, next.index - prevIndex);
				}
				return next;
			}),
		forward: () =>
			Effect.gen(function* () {
				const prevIndex = state.historySnap.index;
				const next = yield* history.forward();
				syncHistory(next);
				if (next.index !== prevIndex) {
					syncBrowserHistory("go", next, next.index - prevIndex);
				}
				return next;
			}),
		openSettings: (screenId: SettingsScreenId | string = "general", triggerId?: string | null) =>
			Effect.gen(function* () {
				const href =
					typeof screenId === "string" && screenId.startsWith("/settings")
						? screenId
						: `/settings/${screenId}`;
				if (state.sidebarState.open && state.sidebarState.mode !== "reserved")
					yield* setSidebarOpen(false);
				const next = yield* history.openSettings(href, triggerId);
				syncHistory(next);
				syncBrowserHistory("push", next);
				return next;
			}),
		closeSettings: (isTriggerMounted?: (id: string) => boolean) =>
			Effect.gen(function* () {
				const doc =
					state.attachedWindow?.document ??
					options.rootDocument ??
					(typeof globalThis.document !== "undefined" ? globalThis.document : null);
				const resolvedCheck =
					isTriggerMounted ?? ((id: string) => doc?.getElementById(id)?.isConnected === true);
				const outcome = yield* history.closeSettings(resolvedCheck);
				syncHistory(outcome.snapshot);
				if (outcome.closed) {
					if (outcome.action === "go" && outcome.delta !== 0) {
						syncBrowserHistory("go", outcome.snapshot, outcome.delta);
					} else if (outcome.action === "replace") {
						syncBrowserHistory("replace", outcome.snapshot);
					}
					restoreFocusTarget(outcome.focusTargetId);
				}
				return outcome;
			}),
		openCompactPanel: (panel: string, item?: string) =>
			Effect.gen(function* () {
				const res = yield* history.openCompactPanel(panel, item);
				syncHistory(res.snapshot);
				syncBrowserHistory(res.pushed ? "push" : "replace", res.snapshot);
				return res.snapshot;
			}),
		closeCompactPanel: () =>
			Effect.gen(function* () {
				const res = yield* history.closeCompactPanel();
				syncHistory(res.snapshot);
				if (res.closed) {
					if (res.action === "back") {
						syncBrowserHistory("go", res.snapshot, -1);
					} else if (res.action === "replace") {
						syncBrowserHistory("replace", res.snapshot);
					}
				}
				return res.snapshot;
			}),
		setSidebarOpen,
		handleSidebarResizeKey: (key: string) => {
			const res = handleSidebarResizeKeydown(
				state.sidebarState,
				key,
				state.layoutSnap.facts.viewportWidthPx,
			);
			if (res.handled) {
				state.sidebarState = res.state;
				state.layoutSnap = Effect.runSync(shellLayout.setSidebarWidth(res.state.committedWidthPx));
				if (res.state.open !== state.layoutSnap.sidebar.open) {
					state.layoutSnap = Effect.runSync(shellLayout.setSidebarOpen(res.state.open));
				}
				state.inspectorSplit = reconcileSplitViewport(
					state.inspectorSplit,
					state.layoutSnap.mainAvailableWidthPx,
					dockConfig(state.layoutSnap, "inspector"),
				);
				notify();
			}
		},
		resizeSplit: (region: PanelRegion, size: number, container: number) => {
			const config = dockConfig(state.layoutSnap, region);
			if (config.handleSizePx === 0) return;
			if (region === "inspector")
				state.inspectorSplit = commitSplitUserResize(state.inspectorSplit, size, container, config);
			else state.bottomSplit = commitSplitUserResize(state.bottomSplit, size, container, config);
			notify();
		},
		handleSplitKey: (region: PanelRegion, key: string) => {
			if (region === "inspector") {
				const res = handleSplitKeydown(
					state.inspectorSplit,
					key,
					state.layoutSnap.mainAvailableWidthPx,
					dockConfig(state.layoutSnap, "inspector"),
				);
				if (res.handled) {
					state.inspectorSplit = res.state;
					notify();
				}
			} else {
				const res = handleSplitKeydown(
					state.bottomSplit,
					key,
					state.layoutSnap.facts.viewportHeightPx,
					dockConfig(state.layoutSnap, "bottom"),
				);
				if (res.handled) {
					state.bottomSplit = res.state;
					notify();
				}
			}
		},
		openCommandPalette: (opts?: {
			readonly initialInput?: string;
			readonly originFocusId?: string | null;
		}) =>
			Effect.gen(function* () {
				if (state.sidebarState.open && state.sidebarState.mode !== "reserved")
					yield* setSidebarOpen(false);
				yield* palette.setStaticItems([
					...staticPaletteItems,
					...Array.from(state.workspace.directory.threads.values(), (thread) => ({
						kind: "thread" as const,
						id: thread.threadId,
						title: thread.title,
					})),
					...Array.from(state.workspace.directory.projects.values(), (project) => ({
						kind: "project" as const,
						id: project.projectId,
						title: project.name,
					})),
				]);
				state.paletteSnap = yield* palette.open({
					threadId: state.workspace.activeThreadId,
					originFocusId: opts?.originFocusId ?? null,
					initialInput: opts?.initialInput ?? "",
				});
				notify();
				return state.paletteSnap;
			}),
		closeCommandPalette: (isOriginAvailable?: (id: string) => boolean) =>
			Effect.gen(function* () {
				const outcome = yield* palette.close(
					isOriginAvailable !== undefined ? { isOriginAvailable } : {},
				);
				state.paletteSnap = yield* SubscriptionRef.get(palette.state);
				notify();
				return outcome;
			}),
		setPaletteInput: (input: string) =>
			Effect.gen(function* () {
				state.paletteSnap = yield* palette.setInput(input);
				notify();
				return state.paletteSnap;
			}),
		retryPaletteSource: (sourceName: string) =>
			Effect.gen(function* () {
				yield* palette.retrySource(sourceName);
				state.paletteSnap = yield* SubscriptionRef.get(palette.state);
				notify();
			}),
	};
}
