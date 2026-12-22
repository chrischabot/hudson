import type { TabSearchItem, TabSearchMode } from "@hudson/elements/tab-search";
import type { ThreadSummary } from "@hudson/shared/conversation";
import type { TeamProposalCardProps } from "@hudson/shared/ui-catalog";
import {
	closeSplitThread,
	createProvisionalDebugThreadSpec,
	createSplitThreadState,
	focusSplitPane,
	openSplitThread,
	setSplitThreadRatio,
	stepSplitThreadRatio,
	swapSplitThreads,
} from "@hudson/ui-logic";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import { agentChoices } from "../agents/choices.ts";
import { applyProposalRoleChoice, type ProposalAgentSelection } from "../agents/view.ts";
import type { DecisionDockState } from "../inbox/decision-dock.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import type { InspectorRailTab } from "./inspector-rail.ts";
import { PLACEMENT_UNDO_BAR_DURATION_MS, type PlacementUndoItem } from "./rail.ts";
import { AppRootMsg } from "./root-messages.ts";
import { createUniqueToken } from "./ssp-helpers.ts";
import { provideSortieOverlay } from "./view.ts";
import { createThreadViewData, whenBusyFor } from "./workspace-defaults.ts";

const TAB_HISTORY_CAP = 20;

let dockMod: typeof import("../inbox/decision-dock.ts") | undefined;
let sortieMod: typeof import("@hudson/app/sortie/index") | undefined;
let sortieOpen = false;
let sortieState: import("@hudson/app/sortie/index").SortiePaletteState | undefined;
const ensureDockMod = () => {
	if (dockMod) return Promise.resolve(dockMod);
	return import("../inbox/decision-dock.ts").then((m) => {
		dockMod = m;
		return m;
	});
};
const ensureSortieMod = () => {
	if (sortieMod) return Promise.resolve(sortieMod);
	return import("@hudson/app/sortie/index").then((m) => {
		sortieMod = m;
		return m;
	});
};

export function createControllerWorkbench(runtime: ShellControllerRuntime) {
	const { options, scope, state, notify } = runtime;
	const ctrl = () => runtime.getController();

	const createDebugThread = (): Effect.Effect<string> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const spec = createProvisionalDebugThreadSpec(nowMs);
			const summary: ThreadSummary = {
				threadId: spec.threadId,
				hostId: spec.hostId || state.workspace.settings.hostId || "host_local",
				rev: 1,
				title: spec.title,
				titleSource: "user",
				kind: "thread",
				workKind: "general",
				access: { level: "workspace", additions: [] },
				lifecycle: "live",
				placement: { state: "here", arbiter: "settled", epoch: 1 },
				residency: "loaded",
				activity: { kind: "idle" },
				attention: {
					approvals: 0,
					questions: 0,
					planReviews: 0,
					secrets: 0,
					decisions: 0,
					oldestPendingAt: null,
					nextInteractionId: null,
				},
				container: { kind: "ordinary" },
				workspace: { label: spec.cwd, path: spec.cwd },
				createdAt: nowMs,
				lastInputAt: null,
				lastActivityAt: nowMs,
				latestRun: null,
				lastVisitedAt: nowMs,
				queued: 0,
				activeConversation: "conv_1",
				head: null,
				pinnedAt: null,
				pinOrderKey: null,
				snoozedUntil: null,
				settledAt: null,
			};
			ctrl().updateWorkspace((prev) => {
				const nextThreads = new Map(prev.directory.threads);
				nextThreads.set(spec.threadId, summary);
				return {
					...prev,
					activeThreadId: spec.threadId,
					directory: { ...prev.directory, threads: nextThreads },
					threads: {
						...prev.threads,
						[spec.threadId]: createThreadViewData({
							threadId: spec.threadId,
							hostId: spec.hostId,
							title: spec.title,
							rows: [],
							composerWhenBusy: whenBusyFor(prev.settings),
						}),
					},
				};
			});
			yield* ctrl().navigate(`/t/${encodeURIComponent(spec.threadId)}`);
			return spec.threadId;
		});

	const placeThreadWithUndo = (
		threadId: string,
		target: "active" | "backlog" | "retired",
	): Effect.Effect<void, unknown> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const summary = state.workspace.directory.threads.get(threadId);
			const hostId = summary?.hostId || state.workspace.settings.hostId;
			let undoToken = `undo_${createUniqueToken()}`;
			let expiresAtMs = nowMs + PLACEMENT_UNDO_BAR_DURATION_MS;
			let previousPlacement: PlacementUndoItem["previousPlacement"] =
				summary?.lifecycle === "archived" ? "retired" : "active";
			if (options.hostQueryCall && hostId) {
				const res = yield* options
					.hostQueryCall(
						hostId,
						"thread.placeWithUndo",
						{ threadId, target },
						new AbortController().signal,
					)
					.pipe(Effect.option);
				if (res._tag === "Some" && res.value && typeof res.value === "object") {
					const r = res.value as Record<string, unknown>;
					if (typeof r.undoToken === "string") undoToken = r.undoToken;
					if (typeof r.expiresAtMs === "number") expiresAtMs = r.expiresAtMs;
					if (
						r.previousPlacement === "active" ||
						r.previousPlacement === "backlog" ||
						r.previousPlacement === "retired"
					) {
						previousPlacement = r.previousPlacement;
					}
				}
			}
			const item: PlacementUndoItem = {
				undoToken,
				threadId,
				title: summary?.title || threadId,
				target,
				previousPlacement,
				createdAtMs: nowMs,
				expiresAtMs,
			};
			state.placementUndo = [item, ...state.placementUndo.filter((u) => u.threadId !== threadId)];
			if (summary) {
				const nextThreads = new Map(state.workspace.directory.threads);
				nextThreads.set(threadId, {
					...summary,
					lifecycle: target === "retired" ? "archived" : "live",
				});
				state.workspace = {
					...state.workspace,
					directory: { ...state.workspace.directory, threads: nextThreads },
				};
			}
			notify();
		});

	const undoThreadPlacement = (undoToken?: string): Effect.Effect<void, unknown> =>
		Effect.gen(function* () {
			const target = undoToken
				? state.placementUndo.find((item) => item.undoToken === undoToken)
				: state.placementUndo[0];
			if (!target) return;
			const summary = state.workspace.directory.threads.get(target.threadId);
			const hostId = summary?.hostId || state.workspace.settings.hostId;
			if (options.hostQueryCall && hostId) {
				yield* options
					.hostQueryCall(
						hostId,
						"thread.undoPlacement",
						{ undoToken: target.undoToken },
						new AbortController().signal,
					)
					.pipe(Effect.ignore);
			}
			if (summary) {
				const nextThreads = new Map(state.workspace.directory.threads);
				nextThreads.set(target.threadId, {
					...summary,
					lifecycle: target.previousPlacement === "retired" ? "archived" : "live",
				});
				state.workspace = {
					...state.workspace,
					directory: { ...state.workspace.directory, threads: nextThreads },
				};
			}
			state.placementUndo = state.placementUndo.filter(
				(item) => item.undoToken !== target.undoToken,
			);
			if (state.placementUndo.length === 0) state.placementUndoExpanded = false;
			notify();
		});

	const dismissPlacementUndo = (undoToken?: string) => {
		state.placementUndo = undoToken
			? state.placementUndo.filter((item) => item.undoToken !== undoToken)
			: [];
		if (state.placementUndo.length === 0) state.placementUndoExpanded = false;
		notify();
	};

	const expirePlacementUndo = () => {
		const nowMs = Effect.runSync(Clock.currentTimeMillis);
		const remaining = state.placementUndo.filter((item) => item.expiresAtMs > nowMs);
		if (remaining.length === state.placementUndo.length) return;
		state.placementUndo = remaining;
		if (remaining.length === 0) state.placementUndoExpanded = false;
		notify();
	};

	const togglePlacementUndoExpand = () => {
		state.placementUndoExpanded = !state.placementUndoExpanded;
		notify();
	};

	const setInspectorTab = (tab: InspectorRailTab) => {
		if (state.inspectorTab === tab) return;
		state.inspectorTab = tab;
		notify();
	};

	const openSplitThreadFn = (threadId: string, side: "left" | "right" = "right") => {
		if (!state.splitThread.left) {
			const current = state.workspace.activeThreadId;
			state.splitThread = current
				? createSplitThreadState(current, threadId, 0.5, side)
				: openSplitThread(state.splitThread, threadId, side);
		} else {
			state.splitThread = openSplitThread(state.splitThread, threadId, side);
		}
		notify();
	};

	const closeSplitSideFn = (side: "left" | "right") => {
		state.splitThread = closeSplitThread(state.splitThread, side);
		notify();
	};

	const swapSplitThreadsFn = () => {
		state.splitThread = swapSplitThreads(state.splitThread);
		notify();
	};

	const unsplitThreads = () => {
		state.splitThread = createSplitThreadState(state.splitThread.left, null);
		notify();
	};

	const setSplitRatioFn = (ratio: number) => {
		state.splitThread = setSplitThreadRatio(
			state.splitThread,
			ratio,
			state.layoutSnap.mainAvailableWidthPx,
		);
		notify();
	};

	const stepSplitRatioFn = (key: string) => {
		state.splitThread = stepSplitThreadRatio(state.splitThread, key);
		notify();
	};

	const focusSplitPaneFn = (side: "left" | "right") => {
		state.splitThread = focusSplitPane(state.splitThread, side);
		notify();
	};

	const openTabSearch = (mode: TabSearchMode) => {
		state.tabSearch = { ...state.tabSearch, open: true, mode, query: "", selectedIndex: 0 };
		notify();
	};

	const closeTabSearch = () => {
		if (!state.tabSearch.open) return;
		state.tabSearch = { ...state.tabSearch, open: false };
		notify();
	};

	const setTabSearchQuery = (query: string) => {
		state.tabSearch = { ...state.tabSearch, query, selectedIndex: 0 };
		notify();
	};

	const setTabSearchMode = (mode: TabSearchMode) => {
		state.tabSearch = { ...state.tabSearch, mode, selectedIndex: 0 };
		notify();
	};

	const moveTabSearchSelection = (delta: number) => {
		state.tabSearch = {
			...state.tabSearch,
			selectedIndex: Math.max(0, state.tabSearch.selectedIndex + delta),
		};
		notify();
	};

	const selectTabSearchItem = (item: TabSearchItem): Effect.Effect<void> =>
		Effect.gen(function* () {
			state.tabSearch = { ...state.tabSearch, open: false };
			notify();
			if (item.kind === "closed") {
				state.tabSearch = {
					...state.tabSearch,
					recentlyClosed: state.tabSearch.recentlyClosed.filter((c) => c.id !== item.id),
				};
				yield* ctrl().navigate(`/t/${encodeURIComponent(item.id)}`);
				return;
			}
			if (item.kind === "open") {
				yield* ctrl().navigate(`/t/${encodeURIComponent(item.id)}`);
			}
		});

	const closeThreadTab = (threadId: string) => {
		const summary = state.workspace.directory.threads.get(threadId);
		const thread = state.workspace.threads[threadId];
		const entry = {
			id: threadId,
			title: summary?.title ?? thread?.title ?? threadId,
			closedAtMs: Effect.runSync(Clock.currentTimeMillis),
		};
		const deduped = state.tabSearch.recentlyClosed.filter((item) => item.id !== entry.id);
		state.tabSearch = {
			...state.tabSearch,
			recentlyClosed: [entry, ...deduped].slice(0, TAB_HISTORY_CAP),
		};
		notify();
	};

	const withDockMod = (
		fn: (m: NonNullable<typeof dockMod>) => DecisionDockState,
		alwaysNotify: boolean,
	) => {
		if (dockMod) {
			state.decisionDock = fn(dockMod);
			if (alwaysNotify) notify();
			return;
		}
		void ensureDockMod().then((m) => {
			state.decisionDock = fn(m);
			notify();
		});
	};

	const reconcileDock = () => {
		if (state.workspace.inbox.shown.length === 0) {
			if (state.decisionDock.items.length > 0) {
				state.decisionDock = {
					folded: true,
					expandedId: null,
					loneLockApplied: false,
					revealedId: null,
					items: [],
				};
			}
			return;
		}
		withDockMod(
			(m) =>
				m.reconcileDecisionDock(
					state.decisionDock,
					m.decisionDockItemsFromInbox(state.workspace.inbox),
				),
			false,
		);
	};

	const toggleDecisionDockFoldFn = () =>
		withDockMod((m) => m.toggleDecisionDockFold(state.decisionDock), true);

	const toggleDecisionDockRowFn = (itemId: string) =>
		withDockMod((m) => m.toggleDecisionDockRow(state.decisionDock, itemId), true);

	const dismissDecisionDockItem = (itemId: string, _version: number) => {
		const nextItems = state.decisionDock.items.filter((item) => item.itemId !== itemId);
		state.decisionDock = {
			...state.decisionDock,
			items: nextItems,
			expandedId: state.decisionDock.expandedId === itemId ? null : state.decisionDock.expandedId,
			folded: nextItems.length === 0 ? true : state.decisionDock.folded,
		};
		notify();
	};

	const answerDecisionDockItem = (
		itemId: string,
		optionIndex: number,
		actionKind?: string,
	): Effect.Effect<void, unknown> => {
		const resolvedKind =
			actionKind ?? ctrl().getState().workspace.inbox.cachedDetails?.[itemId]?.action?.kind;
		return PubSub.publish(ctrl().roomIntents, {
			kind: "inbox",
			event:
				resolvedKind === "decision"
					? { kind: "choose", id: itemId, index: optionIndex }
					: { kind: "answer", id: itemId, value: String(optionIndex) },
		}).pipe(Effect.asVoid);
	};

	const pickProposalAgent = (roleId: string) => {
		ctrl().updateWorkspace((prev) => {
			const card = prev.project.proposalCard;
			const picker = prev.picker;
			if (!card || !picker) return prev;
			return {
				...prev,
				project: {
					...prev.project,
					proposalCard: { ...card, activePicker: { roleId, data: picker } },
				},
			};
		});
	};

	const handleProposalPickerEvent = (event: {
		readonly name: string;
		readonly value?: string | undefined;
	}) => {
		ctrl().updateWorkspace((prev) => {
			const holder = prev.project.proposalCard;
			if (!holder?.activePicker) return prev;
			if (event.name === "close") {
				return {
					...prev,
					project: { ...prev.project, proposalCard: { ...holder, activePicker: undefined } },
				};
			}
			if (event.name !== "choose" || !event.value) return prev;
			const nextCard = applyProposalRoleChoice(
				holder.card,
				holder.activePicker.roleId,
				holder.activePicker.data,
				event.value,
			);
			const chosen = agentChoices(
				holder.activePicker.data.accounts,
				holder.activePicker.data.favorites,
			)
				.flatMap((group) => group.choices)
				.find((c) => c.key === event.value)?.source;
			const selection: ProposalAgentSelection | undefined = chosen
				? {
						roleId: holder.activePicker.roleId,
						hostId: prev.settings.hostId,
						harness: chosen.entry.connection.harness,
						profileId: chosen.entry.connection.profileId,
						generation: chosen.entry.connection.generation,
						model: chosen.slug,
					}
				: undefined;
			const prevSelections = (holder.selections ?? []).filter(
				(s) => s.roleId !== holder.activePicker?.roleId,
			);
			return {
				...prev,
				project: {
					...prev.project,
					proposalCard: {
						...holder,
						card: nextCard,
						activePicker: undefined,
						selections: selection ? [...prevSelections, selection] : prevSelections,
					},
				},
			};
		});
	};

	const launchProposal = (card: TeamProposalCardProps): Effect.Effect<void, unknown> =>
		Effect.gen(function* () {
			const hostId = state.workspace.settings.hostId;
			const holder = state.workspace.project.proposalCard;
			if (!options.hostQueryCall || !hostId) return;
			const editedRoles = card.roles.map((r) => ({
				id: r.id,
				roleId: r.roleId,
				title: r.title,
				stage: r.stage,
				harness: r.harness,
				model: r.model,
				...(r.effort ? { effort: r.effort } : {}),
				ownedPaths: r.ownedPaths,
				readOnly: r.readOnly,
			}));
			const res = yield* options
				.hostQueryCall(
					hostId,
					"proposal.launch",
					{
						proposal: holder?.rawProposal ?? card,
						hostId,
						editedRoles,
					},
					new AbortController().signal,
				)
				.pipe(Effect.option);
			if (res._tag === "Some" && res.value && typeof res.value === "object") {
				const r = res.value as Record<string, unknown>;
				if (typeof r.projectId === "string") {
					yield* ctrl().navigate(`/p/${encodeURIComponent(r.projectId)}`);
				}
			}
		});

	const dispatchWorkbenchAction = (raw: unknown): Effect.Effect<void, unknown> | void => {
		if (!raw || typeof raw !== "object") return;
		const a = raw as Record<string, unknown>;
		switch (a.type) {
			case "inspector.tab":
				if (a.tab === "plan" || a.tab === "team" || a.tab === "deliverables")
					setInspectorTab(a.tab);
				return;
			case "split.drop":
				if (typeof a.threadId === "string" && (a.side === "left" || a.side === "right"))
					openSplitThreadFn(a.threadId, a.side);
				return;
			case "split.select":
				if (typeof a.threadId === "string")
					return ctrl().navigate(`/t/${encodeURIComponent(a.threadId)}`);
				return;
			case "split.close":
				if (a.side === "left" || a.side === "right") closeSplitSideFn(a.side);
				return;
			case "split.unsplit":
				unsplitThreads();
				return;
			case "split.swap":
				swapSplitThreadsFn();
				return;
			case "split.ratio":
				if (typeof a.ratio === "number") setSplitRatioFn(a.ratio);
				return;
			case "split.key":
				if (typeof a.key === "string") stepSplitRatioFn(a.key);
				return;
			case "split.focus":
				if (a.side === "left" || a.side === "right") focusSplitPaneFn(a.side);
				return;
			case "tab.open":
				if (a.mode === "tabs" || a.mode === "quick-open") openTabSearch(a.mode);
				return;
			case "tab.close":
				closeTabSearch();
				return;
			case "tab.query":
				if (typeof a.query === "string") setTabSearchQuery(a.query);
				return;
			case "tab.mode":
				if (a.mode === "tabs" || a.mode === "quick-open") setTabSearchMode(a.mode);
				return;
			case "tab.move":
				if (typeof a.delta === "number") moveTabSearchSelection(a.delta);
				return;
			case "tab.select":
				if (a.item && typeof a.item === "object")
					return selectTabSearchItem(a.item as TabSearchItem);
				return;
			case "undo.one":
				if (typeof a.undoToken === "string") return undoThreadPlacement(a.undoToken);
				return;
			case "undo.all":
				return undoThreadPlacement();
			case "undo.dismiss":
				dismissPlacementUndo(typeof a.undoToken === "string" ? a.undoToken : undefined);
				return;
			case "undo.expire":
				expirePlacementUndo();
				return;
			case "undo.expand":
				togglePlacementUndoExpand();
				return;
			case "deliverable.open":
				if (typeof a.threadId === "string")
					return ctrl().navigate(
						typeof a.href === "string" ? a.href : `/t/${encodeURIComponent(a.threadId)}`,
					);
				return;
			case "dock.fold":
				toggleDecisionDockFoldFn();
				return;
			case "dock.row":
				if (typeof a.itemId === "string") toggleDecisionDockRowFn(a.itemId);
				return;
			case "dock.dismiss":
				if (typeof a.itemId === "string" && typeof a.version === "number")
					dismissDecisionDockItem(a.itemId, a.version);
				return;
			case "dock.answer":
				if (typeof a.itemId === "string" && typeof a.optionIndex === "number")
					return answerDecisionDockItem(
						a.itemId,
						a.optionIndex,
						typeof a.actionKind === "string" ? a.actionKind : undefined,
					);
				return;
			case "proposal.pick":
				if (typeof a.roleId === "string") pickProposalAgent(a.roleId);
				return;
			case "proposal.picker":
				if (a.event && typeof a.event === "object")
					handleProposalPickerEvent(
						a.event as { readonly name: string; readonly value?: string | undefined },
					);
				return;
			case "proposal.launch":
				if (a.proposal && typeof a.proposal === "object")
					return launchProposal(a.proposal as TeamProposalCardProps);
				return;
			case "sortie.toggle":
			case "sortie.close":
			case "sortie.mode":
			case "sortie.host":
			case "sortie.audio":
			case "sortie.chime": {
				if (a.type === "sortie.toggle") sortieOpen = !sortieOpen;
				else if (a.type === "sortie.close") sortieOpen = false;
				if (!sortieOpen) {
					provideSortieOverlay(undefined);
					notify();
					return;
				}
				const renderSortie = (mod: typeof import("@hudson/app/sortie/index")) => {
					sortieState = mod.reduceSortiePaletteState(sortieState, a);
					const activeState = sortieState;
					const msg = (payload: Record<string, unknown>) => AppRootMsg.Workbench({ payload });
					provideSortieOverlay((h) =>
						mod.SortiePaletteView(h, {
							state: activeState,
							onModeChange: (mode) => msg({ type: "sortie.mode", mode }),
							onSelectHost: (hostId) => msg({ type: "sortie.host", hostId }),
							onToggleAudio: (enabled) => msg({ type: "sortie.audio", enabled }),
							onTriggerChime: () => msg({ type: "sortie.chime" }),
							onClose: () => msg({ type: "sortie.close" }),
						}),
					);
					notify();
				};
				if (sortieMod) renderSortie(sortieMod);
				else void ensureSortieMod().then(renderSortie);
				return;
			}
			case "teamSharing.event": {
				const hostId = state.workspace.settings.hostId;
				const hostQueryCall = options.hostQueryCall;
				if (!hostQueryCall || !hostId || !a.event || typeof a.event !== "object") return;
				const event = a.event as import("../team-sharing/view.ts").TeamSharingEvent;
				return Effect.promise(() =>
					import("../team-sharing/view.ts").then((mod) =>
						mod.dispatchTeamSharingEvent({
							event,
							hostId,
							update: (fn) =>
								ctrl().updateWorkspace((prev) => ({
									...prev,
									teamSharing: fn(prev.teamSharing),
								})),
							callHost: (method, params) =>
								Effect.runPromise(
									hostQueryCall(hostId, method, params, new AbortController().signal),
								),
						}),
					),
				);
			}
		}
	};

	void scope;

	return {
		dispatchWorkbenchAction,
		createDebugThread,
		placeThreadWithUndo,
		undoThreadPlacement,
		dismissPlacementUndo,
		expirePlacementUndo,
		togglePlacementUndoExpand,
		setInspectorTab,
		openSplitThread: openSplitThreadFn,
		closeSplitSide: closeSplitSideFn,
		swapSplitThreads: swapSplitThreadsFn,
		unsplitThreads,
		setSplitRatio: setSplitRatioFn,
		stepSplitRatio: stepSplitRatioFn,
		focusSplitPane: focusSplitPaneFn,
		openTabSearch,
		closeTabSearch,
		setTabSearchQuery,
		setTabSearchMode,
		moveTabSearchSelection,
		selectTabSearchItem,
		closeThreadTab,
		reconcileDock,
		toggleDecisionDockFold: toggleDecisionDockFoldFn,
		toggleDecisionDockRow: toggleDecisionDockRowFn,
		dismissDecisionDockItem,
		answerDecisionDockItem,
	};
}
