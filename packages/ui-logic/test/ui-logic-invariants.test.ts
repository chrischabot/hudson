import { describe, expect, test } from "bun:test";
import { DRAFT_CONFLICT_MESSAGE } from "@hudson/client/composer";
import { OutboxConflictError } from "@hudson/client/errors";
import { createDurableOutbox } from "@hudson/client/outbox";
import { createVolatileClientPersistence } from "@hudson/client/persistence";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
	ATTACH_AGAIN_LABEL,
	advanceQuestionnaireStep,
	applyBridgeFrameToMirror,
	applyLocalClientCompositionEnd,
	applyLocalClientFieldEdit,
	applySidebarRowClick,
	applySplitKeyboard,
	applySplitUserResize,
	applySplitViewportResize,
	assertProjectReadBeforeWrite,
	BoundedHeightCache,
	BRIDGE_PROTOCOL_MAJOR,
	beginJumpToMessage,
	buildContinuePacket,
	buildForkPacket,
	buildHostHaltPacket,
	buildInteractionAnswerPacket,
	buildInterruptPacket,
	buildMovePacket,
	buildPaymentAnswerPacket,
	buildQuestionnaireSubmitIntent,
	buildRegeneratePacket,
	buildRewindPacket,
	buildSpaceRefreshSubmission,
	buildSpaceSqlRowIdentity,
	buildStaffOpPacket,
	buildToolStopPacket,
	CommandRegistry,
	computeSplitBounds,
	computeSplitCapacity,
	createBridgeClientMirror,
	createCommandPaletteEngine,
	createDurableReceiptCoordinator,
	createEffectPresentationSession,
	createHostHistoryAdapter,
	createInMemoryBridgeEventStore,
	createInMemoryTombstoneStore,
	createJumpHintController,
	createMemoryController,
	createOverlayStackPolicy,
	createPanelDockStore,
	createQuestionnaireState,
	createScrollAnchorState,
	createSettingsProbeCoordinator,
	createShellLayoutPolicy,
	createSidebarSelection,
	createSpaceSqlMutationRequest,
	createSplitPanelState,
	currencyMinorExponent,
	cycleFocusRegion,
	DEFAULT_KEYBINDINGS,
	defaultKeybindings,
	defaultSpaceRefreshPrompt,
	defaultViewportFacts,
	evaluateForegroundNavigation,
	evaluateReportProofAcceptance,
	executeBulkArchive,
	formatMinorUnits,
	GeneralSettingsValidation,
	HUDSON_MIGRATION_PROMPT,
	INITIAL_COMMAND_CONTEXT,
	isReservedShortcut,
	KeeperDepositValidation,
	MEMORY_APPLY_UNDO_WINDOW_MS,
	MruThreadTracker,
	moveSidebarFocus,
	onUserScroll,
	onUserScrollIntentInterrupt,
	PanelTabAtomFamily,
	PaymentSettingsValidation,
	paletteGroups,
	panelTabKey,
	parseDisplayCurrencyToMinorUnits,
	parseHudsonUrl,
	parseWhen,
	planReflowCompensation,
	READ_PROJECT_BEFORE_WRITE_MESSAGE,
	resolveDepartedThreadFallback,
	resolveInspectorPlacement,
	resolveRootLanding,
	resolveSidebarLayout,
	resolveWidthClass,
	SETTINGS_CHILD_ROUTES,
	SETTINGS_SCREEN_IDS,
	SETTINGS_SCREEN_REGISTRY,
	SETUP_ERROR_MESSAGES,
	setQuestionnaireAnswer,
	settleJumpToMessage,
	ToolSecretValidation,
	UNBOUND_AND_NATIVE_COMMANDS,
	validatePersistedSplitLayout,
	validateShortcut,
} from "../src/index.ts";

describe("@hudson/ui-logic host-neutrality & browser purity", () => {});

describe("Unified host-neutral layout engine", () => {
	test("ShellLayoutPolicy enforces width classes, 876/900 inspector hysteresis, independent bottom dock, and Sidebar 768/848/640 floor", async () => {
		expect(resolveWidthClass(767)).toBe("compact");
		expect(resolveWidthClass(768)).toBe("medium");
		expect(resolveWidthClass(1279)).toBe("medium");
		expect(resolveWidthClass(1280)).toBe("wide");

		expect(resolveInspectorPlacement(899, "sheet-side", "medium")).toBe("sheet-side");
		expect(resolveInspectorPlacement(900, "sheet-side", "medium")).toBe("docked");
		expect(resolveInspectorPlacement(880, "docked", "medium")).toBe("docked");
		expect(resolveInspectorPlacement(876, "docked", "medium")).toBe("docked");
		expect(resolveInspectorPlacement(875, "docked", "medium")).toBe("sheet-side");
		expect(resolveInspectorPlacement(1000, "docked", "compact")).toBe("sheet-full");

		const compactSidebar = resolveSidebarLayout(700, true, 300);
		expect(compactSidebar.mode).toBe("compact-sheet");
		expect(compactSidebar.reservedTrackPx).toBe(0);

		const overlaySidebar = resolveSidebarLayout(848, true, 300);
		expect(overlaySidebar.mode).toBe("overlay");
		expect(overlaySidebar.reservedTrackPx).toBe(0);
		expect(overlaySidebar.overlayOpen).toBe(true);

		const constrainedTrack = resolveSidebarLayout(900, true, 400);
		expect(constrainedTrack.mode).toBe("reserved-track");
		expect(constrainedTrack.reservedTrackPx).toBe(260);
		expect(900 - constrainedTrack.reservedTrackPx).toBe(640);

		const wideTrack = resolveSidebarLayout(1440, true, 600);
		expect(wideTrack.mode).toBe("reserved-track");
		expect(wideTrack.reservedTrackPx).toBe(480);

		await Effect.runPromise(
			Effect.gen(function* () {
				const policy = yield* createShellLayoutPolicy();
				const snap1 = yield* policy.updateViewport({
					...defaultViewportFacts(),
					viewportWidthPx: 1100,
					viewportHeightPx: 700,
					mainWidthPx: 820,
				});
				expect(snap1.inspectorPlacement).toBe("sheet-side");
				expect(snap1.bottomPlacement).toBe("docked");
			}),
		);
	});

	test("SplitPanelPolicy enforces 360/360 and 120/240 floors, 70% cap, handle exclusion, 16px keyboard, Enter toggle, and transient clamp isolation", () => {
		const cap = computeSplitCapacity(1208, 8);
		expect(cap).toBe(1200);
		const bounds = computeSplitBounds("inspector", cap);
		expect(bounds.available).toBe(true);
		expect(bounds.minPx).toBe(360);
		expect(bounds.maxPx).toBe(840);

		const bottomBounds = computeSplitBounds("bottom", 600);
		expect(bottomBounds.minPx).toBe(120);
		expect(bottomBounds.maxPx).toBe(360);

		let state = createSplitPanelState("inspector", 540, 1200);
		expect(state.committedPreferredPx).toBe(540);
		expect(state.actualPx).toBe(540);

		const squeezed = applySplitViewportResize(state, 760);
		expect(squeezed.actualPx).toBe(400);
		expect(squeezed.transientClamp).toBe(true);
		expect(squeezed.committedPreferredPx).toBe(540);

		const expanded = applySplitViewportResize(squeezed, 1200);
		expect(expanded.actualPx).toBe(540);
		expect(expanded.transientClamp).toBe(false);

		const stepLeft = applySplitKeyboard(state, "ArrowLeft", 1200);
		expect(stepLeft.handled).toBe(true);
		expect(stepLeft.state.committedPreferredPx).toBe(556);
		expect(stepLeft.shouldPersist).toBe(true);
		state = stepLeft.state;

		const home = applySplitKeyboard(state, "Home", 1200);
		expect(home.state.actualPx).toBe(360);

		const end = applySplitKeyboard(state, "End", 1200);
		expect(end.state.actualPx).toBe(840);

		const collapsed = applySplitKeyboard(state, "Enter", 1200);
		expect(collapsed.state.collapsed).toBe(true);
		expect(collapsed.state.actualPx).toBe(0);
		expect(collapsed.state.committedPreferredPx).toBe(556);

		const restored = applySplitKeyboard(collapsed.state, "Enter", 1200);
		expect(restored.state.collapsed).toBe(false);
		expect(restored.state.actualPx).toBe(556);

		const userResized = applySplitUserResize(state, 600, 1200);
		expect(userResized.shouldPersist).toBe(true);
		expect(userResized.state.committedPreferredPx).toBe(600);

		expect(
			validatePersistedSplitLayout(["centre", "inspector"], '{"centre":60,"inspector":40}'),
		).toEqual({
			centre: 60,
			inspector: 40,
		});
		expect(
			validatePersistedSplitLayout(["centre", "inspector"], '{"centre":60,"inspector":30}'),
		).toBeNull();
	});

	test("PanelDockStore preserves per-scope UiAtom.family isolation, 10-entry closed undo, owner vs proactive separation, delayed registration, and parked cap", async () => {
		const registry = AtomRegistry.make();
		await Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* createPanelDockStore({
					atomRegistry: registry,
					maxParkedViewers: 2,
				});

				let scopeAChanges = 0;
				let scopeBChanges = 0;
				const unsubA = store.atomRegistry.subscribe(store.getScopeAtom("thread/A"), () => {
					scopeAChanges++;
				});
				const unsubB = store.atomRegistry.subscribe(store.getScopeAtom("thread/B"), () => {
					scopeBChanges++;
				});

				const routeA = { pathname: "/t/A", threadId: "A" };
				const pendingOpened = yield* store.openOwner(
					"thread/A",
					{ kind: "diff", item: "a.ts" },
					routeA,
				);
				expect(pendingOpened).toBe(false);
				expect((yield* store.getScope("thread/A")).pendingRequest?.kind).toBe("diff");

				yield* store.registerKind({
					id: "diff",
					title: "Diff",
					region: "inspector",
					appliesTo: () => true,
				});
				yield* store.registerKind({
					id: "terminal",
					title: "Terminal",
					region: "bottom",
					appliesTo: () => true,
				});

				const scopeA = yield* store.getScope("thread/A");
				expect(scopeA.tabs.length).toBe(1);
				expect(scopeA.visible.inspector).toBe(scopeA.tabs[0]?.key);
				expect(scopeA.ownerChosen).toBe(true);
				expect(scopeAChanges).toBeGreaterThan(0);
				expect(scopeBChanges).toBe(0);

				const proactiveBlocked = yield* store.openProactive(
					"thread/A",
					{ kind: "terminal", item: "t1" },
					routeA,
				);
				expect(proactiveBlocked).toBe(false);

				const proactiveAllowed = yield* store.openProactive(
					"thread/B",
					{ kind: "terminal", item: "t1" },
					{ pathname: "/t/B", threadId: "B" },
				);
				expect(proactiveAllowed).toBe(true);
				expect((yield* store.getScope("thread/B")).agentOpened).toBe(true);

				for (let i = 1; i <= 12; i++) {
					yield* store.openOwner("thread/A", { kind: "diff", item: `f${i}.ts` }, routeA);
					yield* store.closeTab("thread/A", "inspector");
				}
				const afterCloses = yield* store.getScope("thread/A");
				expect(afterCloses.closed.length).toBe(10);
				expect(afterCloses.closed[0]?.tab.item).toBe("f3.ts");
				expect(afterCloses.closed[9]?.tab.item).toBe("f12.ts");

				const reopened = yield* store.reopenClosedTab("thread/A");
				expect(reopened).toBe(true);
				const afterReopen = yield* store.getScope("thread/A");
				expect(afterReopen.tabs.some((t) => t.item === "f12.ts")).toBe(true);
				expect(afterReopen.focusTarget?.scopeKey).toBe("thread/A");

				yield* store.openOwner("thread/A", { kind: "diff", item: "p1.ts" }, routeA);
				yield* store.openOwner("thread/A", { kind: "diff", item: "p2.ts" }, routeA);
				yield* store.openOwner("thread/A", { kind: "diff", item: "p3.ts" }, routeA);
				expect((yield* store.getScope("thread/A")).parkedViewerKeys.length).toBeLessThanOrEqual(2);

				unsubA();
				unsubB();
			}),
		);
	});

	test("OverlayStackPolicy arbitrates topmost layer precedence and ScrollAnchorPolicy halts writes on user intent", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const stack = yield* createOverlayStackPolicy();
				yield* stack.push({
					id: "panel",
					kind: "compact-panel",
					triggerId: "panel-btn",
					modal: false,
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
				yield* stack.push({
					id: "settings",
					kind: "settings-modal",
					triggerId: "settings-btn",
					modal: true,
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
				yield* stack.push({
					id: "menu",
					kind: "menu",
					triggerId: "menu-btn",
					modal: false,
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});

				const d1 = yield* stack.dismissTopmost("escape");
				expect(d1.dismissed?.id).toBe("menu");
				expect(d1.focusTargetId).toBe("menu-btn");

				const d2 = yield* stack.dismissTopmost("escape", () => false);
				expect(d2.dismissed?.id).toBe("settings");
				expect(d2.focusTargetId).toBe("main");

				const d3 = yield* stack.dismissTopmost("back");
				expect(d3.dismissed?.id).toBe("panel");
				expect(d3.focusTargetId).toBe("panel-btn");
			}),
		);

		let anchor = createScrollAnchorState(1);
		anchor = onUserScroll(anchor, {
			scrollTopPx: 992,
			scrollHeightPx: 1400,
			clientHeightPx: 400,
			visibleAnchorKey: "row-10",
			visibleAnchorOffsetPx: 12,
		});
		expect(anchor.mode).toBe("following-bottom");

		anchor = onUserScroll(anchor, {
			scrollTopPx: 900,
			scrollHeightPx: 1400,
			clientHeightPx: 400,
			visibleAnchorKey: "row-7",
			visibleAnchorOffsetPx: 18,
		});
		expect(anchor.mode).toBe("free-scrolling");
		expect(planReflowCompensation(anchor, 42).writeScrollTopDeltaPx).toBe(0);

		anchor = beginJumpToMessage(anchor, "row-2");
		expect(anchor.mode).toBe("settling-jump");
		expect(anchor.peekPx).toBe(64);
		anchor = settleJumpToMessage(anchor, "row-2", 64);
		expect(anchor.mode).toBe("anchored-to-message");
		expect(planReflowCompensation(anchor, 25).writeScrollTopDeltaPx).toBe(25);

		anchor = onUserScrollIntentInterrupt(anchor);
		expect(anchor.automatedWritesHalted).toBe(true);
		expect(planReflowCompensation(anchor, 25).suppressedByUserIntent).toBe(true);

		const cache = new BoundedHeightCache(3);
		for (let i = 0; i < 5; i++) {
			cache.set(
				{
					datasetGeneration: 1,
					rowKey: `r-${i}`,
					rowRevision: 1,
					containerWidthBucket: 800,
					fontScale: 1,
				},
				40 + i,
			);
		}
		expect(cache.size).toBe(3);
		expect(
			cache.get({
				datasetGeneration: 1,
				rowKey: "r-0",
				rowRevision: 1,
				containerWidthBucket: 800,
				fontScale: 1,
			}),
		).toBeUndefined();
	});
});

describe("Typed Route Tree & HostHistoryAdapter", () => {
	test("parses all Hudson routes, all 16 settings children, /events normalization, legacy at, c without /, i>e priority", () => {
		for (const slug of SETTINGS_CHILD_ROUTES) {
			const parsed = parseHudsonUrl(`/settings/${slug}`);
			expect(parsed.notFound).toBe(false);
		}
		expect(SETTINGS_CHILD_ROUTES.length).toBe(16);

		const threadJump = parseHudsonUrl(
			"/t/thr-1?c=main&at=42&i=int-9&panel=diff&item=a.ts&raw=keep",
		);
		expect(threadJump.route._tag).toBe("Thread");
		expect(threadJump.rawSearch.raw).toBe("keep");
		expect(threadJump.conversationSearch.c).toBe("main");
		expect(threadJump.conversationSearch.e).toBe(42);
		expect(threadJump.conversationSearch.i).toBe("int-9");
		expect(threadJump.jumpTarget).toEqual({ kind: "interaction", interactionId: "int-9" });

		const invalidC = parseHudsonUrl("/t/thr-1?c=bad/branch&e=12");
		expect(invalidC.conversationSearch.c).toBeUndefined();
		expect(invalidC.jumpTarget).toEqual({ kind: "entry", entryIndex: 12 });

		const projectEvents = parseHudsonUrl("/p/proj-1/events#sec");
		expect(projectEvents.route._tag).toBe("ProjectTab");
		expect(projectEvents.normalizedHref).toBe("/p/proj-1?panel=project&item=events#sec");

		const notFound = parseHudsonUrl("/does/not/exist");
		expect(notFound.notFound).toBe(true);
		expect(notFound.route._tag).toBe("NotFound");

		expect(resolveRootLanding(true)).toBe("/needs-you");
		expect(resolveRootLanding(false)).toBe("/pair");
	});

	test("HostHistoryAdapter enforces desktopSettingsHistory, hudsonPanelReturn, both-regions-open, unique entry keys, and B1 state privacy", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const cold = yield* createHostHistoryAdapter({ initialHref: "/settings/account" });
				const coldSnap = yield* SubscriptionRef.get(cold.snapshot);
				expect(coldSnap.settingsOpen).toBe(true);
				expect(coldSnap.background.href).toBe("/");
				const coldClose = yield* cold.closeSettings();
				expect(coldClose.action).toBe("replace");
				expect(coldClose.snapshot.current.href).toBe("/");
				expect(coldClose.focusTargetId).toBe("main");

				const hist = yield* createHostHistoryAdapter({ initialHref: "/t/t1?foo=bar#top" });
				const firstEntryKey = (yield* SubscriptionRef.get(hist.snapshot)).current.state.entryKey;
				const dupPush = yield* hist.push("/t/t1?foo=bar#top", {
					state: {
						anchorKey: "row-4",
						pixelOffset: 12,
						messageBody: "SECRET BODY MUST NOT PERSIST",
						draftText: "SECRET DRAFT",
						password: "secret",
					},
				});
				expect(dupPush.index).toBe(1);
				expect(dupPush.current.state.entryKey).not.toBe(firstEntryKey);
				const stateKeys = Object.keys(dupPush.current.state);
				expect(stateKeys).not.toContain("messageBody");
				expect(stateKeys).not.toContain("draftText");
				expect(stateKeys).not.toContain("password");
				expect(dupPush.current.state.anchorKey).toBe("row-4");

				const openedPanel = yield* hist.openCompactPanel("diff", "a.ts");
				expect(openedPanel.pushed).toBe(true);
				expect(openedPanel.snapshot.current.href).toBe("/t/t1?foo=bar&panel=diff&item=a.ts#top");
				expect(openedPanel.snapshot.current.state.hudsonPanelReturn).toBe("/t/t1?foo=bar#top");

				const switchedTab = yield* hist.openCompactPanel("files", "b.ts");
				expect(switchedTab.pushed).toBe(false);
				expect(switchedTab.snapshot.current.href).toBe("/t/t1?foo=bar&panel=files&item=b.ts#top");
				expect(switchedTab.snapshot.current.state.hudsonPanelReturn).toBe("/t/t1?foo=bar#top");

				yield* hist.openSettings("/settings/general", "settings-trigger");
				yield* hist.push("/settings/usage?tab=hosts");
				yield* hist.push("/settings/models");
				const inSettings = yield* SubscriptionRef.get(hist.snapshot);
				expect(inSettings.settingsOpen).toBe(true);
				expect(inSettings.background.href).toBe("/t/t1?foo=bar&panel=files&item=b.ts#top");

				const closedSettings = yield* hist.closeSettings((id) => id === "settings-trigger");
				expect(closedSettings.action).toBe("go");
				expect(closedSettings.delta).toBe(-3);
				expect(closedSettings.focusTargetId).toBe("settings-trigger");
				expect(closedSettings.snapshot.settingsOpen).toBe(false);
				expect(closedSettings.snapshot.current.href).toBe(
					"/t/t1?foo=bar&panel=files&item=b.ts#top",
				);
				expect(closedSettings.snapshot.current.state.hudsonPanelReturn).toBe("/t/t1?foo=bar#top");

				const closedPanel = yield* hist.closeCompactPanel();
				expect(closedPanel.action).toBe("back");
				expect(closedPanel.snapshot.current.href).toBe("/t/t1?foo=bar#top");
			}),
		);
	});
});

describe("CommandRegistry & CommandPaletteEngine", () => {
	test("preserves exact 66 default bindings / 66 unique labels, parseWhen, reserved shortcuts, IME/AltGraph/repeat, F6 cycle, 500ms Escape Escape, and 200ms Mod jump hints", async () => {
		expect(DEFAULT_KEYBINDINGS.length).toBe(66);
		expect(new Set(DEFAULT_KEYBINDINGS.map((b) => b.label)).size).toBe(66);
		expect(new Set(DEFAULT_KEYBINDINGS.map((b) => b.id)).size).toBe(66);
		expect(UNBOUND_AND_NATIVE_COMMANDS.some((c) => c.id === "app.hold-everything")).toBe(true);

		const rules = defaultKeybindings("mac");
		expect(rules.length).toBeGreaterThanOrEqual(66);

		const pred = parseWhen("threadOpen && !overlayOpen && (composerFocus || dockFocus)");
		expect(
			pred({
				...INITIAL_COMMAND_CONTEXT,
				threadOpen: true,
				overlayOpen: false,
				composerFocus: true,
			}),
		).toBe(true);
		expect(
			pred({
				...INITIAL_COMMAND_CONTEXT,
				threadOpen: true,
				overlayOpen: true,
				composerFocus: true,
			}),
		).toBe(false);
		expect(() => parseWhen("unknownKey")).toThrow();

		expect(isReservedShortcut("meta+q", "mac", "desktop")).toBe(true);
		expect(isReservedShortcut("meta+h", "mac", "desktop")).toBe(true);
		expect(isReservedShortcut("meta+tab", "mac", "desktop")).toBe(true);
		expect(isReservedShortcut("meta+w", "mac", "web")).toBe(true);
		expect(() => validateShortcut("Mod+Q", "mac", "desktop")).toThrow();

		const registry = new CommandRegistry("mac");
		registry.register({
			id: "composer.rewind",
			title: "Rewind conversation",
			category: "Composer",
			run: () => {},
		});
		registry.register({
			id: "list.undo",
			title: "Undo last list action",
			category: "List",
			run: () => {},
		});
		registry.register({
			id: "app.palette",
			title: "Search Hudson",
			category: "App",
			run: () => {},
		});

		const composerCtx = {
			...INITIAL_COMMAND_CONTEXT,
			"surface.desktop": true,
			"surface.web": false,
			composerFocus: true,
			threadOpen: true,
			threadRunning: false,
		};

		expect(
			registry.dispatchKeyEvent({ key: "k", metaKey: true, isComposing: true }, composerCtx, 100),
		).toEqual({ kind: "ignored", reason: "ime_or_altgraph" });
		expect(
			registry.dispatchKeyEvent({ key: "k", metaKey: true, keyCode: 229 }, composerCtx, 100),
		).toEqual({ kind: "ignored", reason: "ime_or_altgraph" });
		expect(
			registry.dispatchKeyEvent({ key: "k", metaKey: true, altGraph: true }, composerCtx, 100),
		).toEqual({ kind: "ignored", reason: "ime_or_altgraph" });

		expect(
			registry.dispatchKeyEvent({ key: "k", metaKey: true, repeat: true }, composerCtx, 100),
		).toEqual({ kind: "ignored", reason: "key_repeat" });

		const listCtx = { ...composerCtx, composerFocus: false, inputFocus: false, listFocus: true };
		expect(
			registry.dispatchKeyEvent({ key: "z", metaKey: true, repeat: true }, listCtx, 100).kind,
		).toBe("matched");

		expect(
			registry.dispatchKeyEvent({ key: "Escape", targetId: "editor-1" }, composerCtx, 1000, true),
		).toEqual({ kind: "prefix_pending", prefix: "escape" });
		expect(
			registry.dispatchKeyEvent({ key: "Escape", targetId: "editor-1" }, composerCtx, 1450, true),
		).toEqual({ kind: "matched", commandId: "composer.rewind", keystroke: "escape escape" });

		expect(
			registry.dispatchKeyEvent({ key: "Escape", targetId: "editor-1" }, composerCtx, 2000, true),
		).toEqual({ kind: "prefix_pending", prefix: "escape" });
		expect(
			registry.dispatchKeyEvent({ key: "Escape", targetId: "editor-1" }, composerCtx, 2600, true)
				.kind,
		).toBe("prefix_pending");

		const mounted = new Set(["toast", "sidebar", "content", "composer", "bottom"] as const);
		expect(
			cycleFocusRegion({
				mountedRegions: mounted,
				hasActionableToast: true,
				currentRegion: null,
				direction: 1,
			}),
		).toBe("toast");
		expect(
			cycleFocusRegion({
				mountedRegions: mounted,
				hasActionableToast: true,
				currentRegion: "content",
				direction: 1,
			}),
		).toBe("composer");
		expect(
			cycleFocusRegion({
				mountedRegions: mounted,
				hasActionableToast: false,
				currentRegion: "composer",
				direction: 1,
			}),
		).toBe("bottom");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const hints = yield* createJumpHintController();
					yield* hints.onModifierDown(false);
					expect(yield* SubscriptionRef.get(hints.visible)).toBe(false);
					yield* TestClock.adjust(Duration.millis(199));
					expect(yield* SubscriptionRef.get(hints.visible)).toBe(false);
					yield* TestClock.adjust(Duration.millis(1));
					expect(yield* SubscriptionRef.get(hints.visible)).toBe(true);
					yield* hints.onModifierUpOrOtherKey();
					expect(yield* SubscriptionRef.get(hints.visible)).toBe(false);
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("CommandPaletteEngine cancels stale async source searches, retries failed sources independently, guards IME, and returns origin focus", async () => {
		let staleAborted = false;
		let failOnce = true;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const slowGate = yield* Deferred.make<void>();
					const engine = yield* createCommandPaletteEngine({
						staticItems: [
							{ kind: "command", id: "app.settings", title: "Settings" },
							{ kind: "thread", id: "t-1", title: "Release checklist" },
						],
						sources: [
							{
								name: "slow-messages",
								search: (query, _threadId, signal) =>
									Effect.gen(function* () {
										signal.addEventListener("abort", () => {
											staleAborted = true;
										});
										if (query === "first") {
											yield* Deferred.await(slowGate);
										}
										return [{ kind: "message", id: `m-${query}`, title: `Hit ${query}` }];
									}),
							},
							{
								name: "flaky-source",
								search: (query) =>
									failOnce
										? Effect.fail(new Error("boom"))
										: Effect.succeed([
												{ kind: "message", id: `f-${query}`, title: `Recovered ${query}` },
											]),
							},
						],
					});

					yield* engine.open({ threadId: "t-1", originFocusId: "composer-input" });
					yield* engine.setInput("first");
					yield* Effect.yieldNow;
					yield* engine.setInput("second");
					yield* Deferred.succeed(slowGate, undefined);
					yield* Effect.yieldNow;
					yield* Effect.yieldNow;

					expect(staleAborted).toBe(true);
					const s1 = yield* SubscriptionRef.get(engine.state);
					expect(s1.sources["slow-messages"]?.status).toBe("ready");
					expect(s1.sources["flaky-source"]?.status).toBe("error");

					failOnce = false;
					yield* engine.retrySource("flaky-source");
					yield* Effect.yieldNow;
					yield* Effect.yieldNow;
					const s2 = yield* SubscriptionRef.get(engine.state);
					expect(s2.sources["flaky-source"]?.status).toBe("ready");
					expect(s2.sources["slow-messages"]?.status).toBe("ready");

					const imeClose = yield* engine.close({ isComposing: true });
					expect(imeClose.closed).toBe(false);

					const realClose = yield* engine.close();
					expect(realClose.closed).toBe(true);
					expect(realClose.focusTargetId).toBe("composer-input");
				}),
			),
		);

		const grouped = paletteGroups({
			input: "> set",
			items: [
				{ kind: "command", id: "c1", title: "Settings" },
				{ kind: "thread", id: "t1", title: "Settings discussion" },
			],
			history: new Map(),
			threadId: "t1",
		});
		expect(grouped.length).toBe(1);
		expect(grouped[0]?.kind).toBe("command");
	});
});

describe("DurableReceiptCoordinator (BP05 §3.1, ADR-E10)", () => {
	test("survives modal unmount/reopen, deduplicates double-taps, guards blobs & foreground nav, and isolates all 3 non-outbox exceptions", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const scope = { accountId: "acc-1", principalId: "pr-1" };
				const persistence = yield* createVolatileClientPersistence();
				const outbox = yield* createDurableOutbox(scope, persistence);
				const coord = yield* createDurableReceiptCoordinator({
					scope,
					persistence,
					outbox,
					initialForeground: { windowId: "w1", routeHref: "/new", draftRevision: 1 },
				});

				const c1 = yield* coord.submitDurableIntent({
					clientIntentId: "tap-1",
					hostId: "h1",
					threadId: "thr-1",
					operationKind: "mutation",
					targetKey: "settings:proj-1",
					payload: { op: "update_limits", max: 10 },
				});
				expect(c1.deduplicated).toBe(false);

				const c2 = yield* coord.submitDurableIntent({
					clientIntentId: "tap-2",
					hostId: "h1",
					threadId: "thr-1",
					operationKind: "mutation",
					targetKey: "settings:proj-1",
					payload: { op: "update_limits", max: 10 },
				});
				expect(c2.deduplicated).toBe(true);
				expect(c2.requestId).toBe(c1.requestId);

				const reopenedCoord = yield* createDurableReceiptCoordinator({
					scope,
					persistence,
					outbox,
				});
				const rehydrated = yield* reopenedCoord.rehydrateModalReceipts(
					"mutation",
					"settings:proj-1",
				);
				expect(rehydrated.length).toBe(1);
				expect(rehydrated[0]?.busy).toBe(true);

				yield* outbox.observeReceipt({
					requestId: c1.requestId,
					source: "wire",
					status: "applied",
				});
				const afterSettle = yield* reopenedCoord.getModalReceipt(
					"mutation",
					"settings:proj-1",
					c1.requestId,
				);
				expect(afterSettle?.completed).toBe(true);
				expect(afterSettle?.busy).toBe(false);

				const missingBlob = yield* coord.checkAttachmentBlobs(
					[{ attachmentId: "a1", name: "spec.pdf", blobHash: "sha-missing" }],
					() => Effect.succeed(false),
				);
				expect(missingBlob.ok).toBe(false);
				if (!missingBlob.ok) {
					expect(missingBlob.label).toBe(ATTACH_AGAIN_LABEL);
					expect(missingBlob.missingAttachmentIds).toEqual(["a1"]);
				}

				yield* persistence.putDraft({
					accountId: scope.accountId,
					principalId: scope.principalId,
					threadKey: "_new_",
					text: "hello",
					revision: 1,
					departureGeneration: 0,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: "sig-current",
					updatedAt: 10,
				});

				const conflictExit = yield* Effect.exit(
					coord.submitFirstThreadDraft({
						clientIntentId: "new-1",
						hostId: "h1",
						localId: "loc-1",
						draftThreadKey: "_new_",
						draftRevision: 1,
						expectedConflictSignature: "sig-stale",
						payload: { text: "hello" },
						foreground: { windowId: "w1", routeHref: "/new", draftRevision: 1 },
					}),
				);
				expect(Exit.isFailure(conflictExit)).toBe(true);
				if (Exit.isFailure(conflictExit)) {
					expect(String(conflictExit.cause)).toContain(DRAFT_CONFLICT_MESSAGE);
				}

				const submittedNew = yield* coord.submitFirstThreadDraft({
					clientIntentId: "new-2",
					hostId: "h1",
					localId: "loc-2",
					draftThreadKey: "_new_",
					draftRevision: 1,
					expectedConflictSignature: "sig-current",
					payload: { text: "hello" },
					foreground: { windowId: "w1", routeHref: "/new", draftRevision: 1 },
					optimisticNavHref: "/t/loc-2",
				});

				const navWhenForeground = yield* coord.resolveFirstThreadOutcome(submittedNew.tracked, {
					...submittedNew.commit.receipt,
					status: "applied",
					createdId: "thr-created-1",
				});
				expect(navWhenForeground).toEqual({
					action: "navigate",
					href: "/t/thr-created-1",
					createdId: "thr-created-1",
				});

				const rollbackWhenRefused = yield* coord.resolveFirstThreadOutcome(submittedNew.tracked, {
					...submittedNew.commit.receipt,
					status: "rejected",
					detailJson: '{"reason":"denied"}',
				});
				expect(rollbackWhenRefused.action).toBe("rollback");

				yield* coord.setForeground({ windowId: "w1", routeHref: "/today", draftRevision: 1 });
				const bgComplete = yield* coord.resolveFirstThreadOutcome(submittedNew.tracked, {
					...submittedNew.commit.receipt,
					status: "applied",
					createdId: "thr-created-1",
				});
				expect(bgComplete).toEqual({
					action: "background_complete",
					createdId: "thr-created-1",
				});

				const secretFailed = yield* coord.submitDirectSecret({
					hostId: "h1",
					threadId: "thr-1",
					interactionId: "int-secret",
					secret: Redacted.make("super-secret-value"),
					secretPort: {
						putSecretDirect: () =>
							Effect.fail(
								new OutboxConflictError({
									code: "secret_reentry_required",
									message: "disconnected",
								}),
							),
					},
				});
				expect(secretFailed.kind).toBe("reentry_required");
				const allOutbox = yield* persistence.listOutbox(scope);
				expect(allOutbox.some((r) => r.payloadJson.includes("super-secret-value"))).toBe(false);

				const volatileFail = yield* coord.submitVolatile({
					hostId: "h1",
					threadId: "thr-1",
					operationKind: "thread.message",
					payload: { text: "volatile-draft" },
					sendAuthoritative: () => Effect.succeed({ ok: false, reason: "offline" }),
				});
				expect(volatileFail.kind).toBe("failed_draft_preserved");

				const wipe = yield* coord.initiateDeviceOrAccountErase("owner_request");
				expect(wipe.reason).toBe("owner_request");
				expect((yield* coord.getPendingErase())?.reason).toBe("owner_request");
				expect(yield* coord.finishDeviceOrAccountErase()).toBe(true);
			}),
		);
	});
});

describe("M20 & M21 Screen Controllers", () => {
	test("Model-facing action packets enforce eligibility, cause-derived requestIds, CAS, and unsupported external harness preservation", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const threadId = `thr_${"0".repeat(26)}`;
				const hostA = `host_${"a".repeat(26)}`;
				const hostB = `host_${"b".repeat(26)}`;
				const interactionId = `int_${"0".repeat(26)}`;
				const migrationId = "mig_018f0000-0000-7000-8000-000000000001";

				const regen1 = yield* buildRegeneratePacket({
					hostId: hostA,
					threadId,
					conversationId: 1,
					targetOpenerEntryId: 5,
					branchId: "main",
					turnOpenedByInput: true,
					turnSettled: true,
					threadRunning: false,
					activeBranchReady: true,
				});
				const regen2 = yield* buildRegeneratePacket({
					hostId: hostA,
					threadId,
					conversationId: 1,
					targetOpenerEntryId: 5,
					branchId: "main",
					turnOpenedByInput: true,
					turnSettled: true,
					threadRunning: false,
					activeBranchReady: true,
				});
				expect(regen1.method).toBe("thread.rewind");
				expect(regen1.params.mode).toBe("regenerate");
				expect(regen1.params.restoreFiles).toBe(false);
				expect(regen1.requestId).toBe(regen2.requestId);

				const rewind = yield* buildRewindPacket({
					hostId: hostA,
					threadId,
					conversationId: 1,
					entryId: 3,
					checkpointMode: "workspace_and_conversation",
					irreversibleEffects: ["sent_email"],
					expectedHistoryGeneration: 2,
					threadRunning: false,
				});
				expect(rewind.method).toBe("thread.rewind");
				expect(rewind.params.toEntryId).toBe(3);
				expect(rewind.params.restoreFiles).toBe(true);

				const fork = yield* buildForkPacket({
					hostId: hostA,
					sourceThreadId: threadId,
					conversationId: 1,
					entryId: 4,
					title: "Branch exploration",
					workspace: "worktree",
				});
				expect(fork.method).toBe("thread.fork");
				expect(fork.params.threadId).toBe(threadId);
				expect(fork.params.atEntryId).toBe(4);
				expect(fork.params.workspace).toBe("worktree");

				const intKeep = yield* buildInterruptPacket({
					hostId: hostA,
					threadId,
					runId: "r1",
					queuePolicy: "keep",
				});
				const intWithdraw = yield* buildInterruptPacket({
					hostId: hostA,
					threadId,
					runId: "r1",
					queuePolicy: "withdraw",
				});
				expect(intKeep.requestId).not.toBe(intWithdraw.requestId);
				expect(intKeep.params.thread).toBe(threadId);
				expect(intKeep.params.queue).toBe("keep");

				const cont = yield* buildContinuePacket({
					hostId: hostA,
					threadId,
					lastFailedRunId: "r1",
					stopReason: "length",
					threadRunning: false,
					isNewestRun: true,
				});
				expect(cont.method).toBe("thread.continue");
				expect(cont.params.thread).toBe(threadId);

				const unsupportedToolStop = yield* Effect.exit(
					buildToolStopPacket({
						hostId: hostA,
						threadId,
						conversationId: 1,
						taskId: 2,
						callId: "call-1",
						supportsToolStop: false,
					}),
				);
				expect(Exit.isFailure(unsupportedToolStop)).toBe(true);

				const halt = yield* buildHostHaltPacket({
					hostId: hostA,
					accountId: "a1",
					haltCascadeRevision: 7,
					ownerSurfaceAuthenticated: true,
				});
				expect(halt.method).toBe("control.halt");
				expect(halt.params.scope).toBe("host");
				expect(halt.params.set).toBe(true);

				const answer = yield* buildInteractionAnswerPacket({
					hostId: hostA,
					threadId,
					interactionId,
					displayedRevision: 2,
					currentRevision: 2,
					alreadyAnswered: false,
					resolution: "request_changes",
					assumptionEdits: { a1: "revised" },
				});
				expect(answer.params.revision).toBe(2);
				expect(answer.params.resolution).toEqual({
					kind: "plan_review",
					outcome: "request_changes",
					planRevision: 2,
					feedback: '{"a1":"revised"}',
				});

				const payment = yield* buildPaymentAnswerPacket({
					hostId: hostA,
					threadId,
					interactionId,
					displayedRevision: 1,
					decision: "approve",
					maskedInstrument: "Visa •••• 4242",
					amountMinorUnits: 1250,
					currencyCode: "usd",
					termsDigest: "sha-terms",
					checkoutEvidenceId: "ev-1",
				});
				expect(payment.method).toBe("interaction.answer");
				expect(payment.params.resolution).toEqual({ kind: "approval", decision: "allow_once" });

				const move = yield* buildMovePacket({
					phase: "commit",
					threadId,
					sourceHostId: hostA,
					targetHostId: hostB,
					migrationId,
					placementEpoch: 3,
					nonce: "n1",
				});
				expect(move.method).toBe("thread.move");
				if (move.method === "thread.move") {
					expect(move.params.toHostId).toBe(hostB);
				}
			}),
		);
	});

	test("Sidebar selection, bulk archive inverse undo, departed fallback, MRU cycling, and NeedsYou controller", async () => {
		const rows = ["t1", "t2", "t3", "t4"];
		let sel = createSidebarSelection("t1");
		sel = applySidebarRowClick(sel, rows, "t3", { shiftKey: true });
		expect(sel.selectedIds).toEqual(["t1", "t2", "t3"]);
		sel = applySidebarRowClick(sel, rows, "t2", { modKey: true });
		expect(sel.selectedIds).toEqual(["t1", "t3"]);
		sel = moveSidebarFocus(sel, rows, "down", false);
		expect(sel.focusedId).toBe("t3");

		const undoLog: string[] = [];
		const bulk = await Effect.runPromise(
			executeBulkArchive(
				["t1", "t2", "t3"],
				(id) => (id === "t2" ? Effect.fail("host offline") : Effect.void),
				(id) =>
					Effect.sync(() => {
						undoLog.push(id);
					}),
			),
		);
		expect(bulk.succeededIds).toEqual(["t1", "t3"]);
		expect(bulk.failed.length).toBe(1);
		expect(bulk.inverseUndoOrder).toEqual(["t3", "t1"]);
		await Effect.runPromise(bulk.undo());
		expect(undoLog).toEqual(["t3", "t1"]);

		expect(resolveDepartedThreadFallback("t2", rows, new Set(["t1", "t3", "t4"]))).toBe("/t/t3");
		expect(resolveDepartedThreadFallback("t4", rows, new Set(["t1"]))).toBe("/t/t1");
		expect(resolveDepartedThreadFallback("t1", rows, new Set())).toBe("/new");

		const mru = new MruThreadTracker();
		mru.visit("t1");
		mru.visit("t2");
		mru.visit("t3");
		expect(mru.step("t3", 1)).toBe("t2");
		expect(mru.step("t2", 1)).toBe("t1");
	});

	test("Staff CAS, ReportProof 5 outcomes, Memory hard-forget non-resurrection & verbatim prompt, Spaces SQL & refresh prompt, and Questionnaire", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const staleStaff = yield* Effect.exit(
					buildStaffOpPacket({
						op: "staff_hire",
						projectId: "p1",
						expectedVersion: 1,
						currentVersion: 2,
						payload: { role: "researcher" },
					}),
				);
				expect(Exit.isFailure(staleStaff)).toBe(true);

				const rpSending = yield* evaluateReportProofAcceptance({
					projectId: "p1",
					workItemId: "w1",
					shownRevision: 3,
					currentRevision: 3,
					expectedRowVersion: 4,
					managerClosed: true,
					alreadyAccepted: false,
					networkState: "connected",
				});
				expect(rpSending.outcome).toBe("sending");
				expect(rpSending.packet).not.toBeNull();
				const rpDelivered = yield* evaluateReportProofAcceptance({
					projectId: "p1",
					workItemId: "w1",
					shownRevision: 3,
					currentRevision: 3,
					expectedRowVersion: 4,
					managerClosed: true,
					alreadyAccepted: false,
					networkState: "connected",
					receipt: { requestId: rpSending.packet?.requestId ?? "", status: "delivered" },
				});
				expect(rpDelivered.outcome).toBe("delivered");
				expect(
					(yield* evaluateReportProofAcceptance({
						projectId: "p1",
						workItemId: "w1",
						shownRevision: 2,
						currentRevision: 3,
						expectedRowVersion: 4,
						managerClosed: true,
						alreadyAccepted: false,
						networkState: "connected",
					})).outcome,
				).toBe("stale_acceptance");
				expect(
					(yield* evaluateReportProofAcceptance({
						projectId: "p1",
						workItemId: "w1",
						shownRevision: 3,
						currentRevision: 3,
						expectedRowVersion: 4,
						managerClosed: true,
						alreadyAccepted: true,
						networkState: "connected",
					})).outcome,
				).toBe("already_accepted");
				expect(
					(yield* evaluateReportProofAcceptance({
						projectId: "p1",
						workItemId: "w1",
						shownRevision: 3,
						currentRevision: 3,
						expectedRowVersion: 4,
						managerClosed: true,
						alreadyAccepted: false,
						networkState: "offline",
					})).outcome,
				).toBe("queued");
				expect(
					(yield* evaluateReportProofAcceptance({
						projectId: "p1",
						workItemId: "w1",
						shownRevision: 3,
						currentRevision: 3,
						expectedRowVersion: 4,
						managerClosed: true,
						alreadyAccepted: false,
						networkState: "failed",
					})).outcome,
				).toBe("failed");

				expect(HUDSON_MIGRATION_PROMPT).toContain(
					"Export everything durable you know about me so I can move my personal context into Hudson.",
				);
				expect(HUDSON_MIGRATION_PROMPT).toContain("## Anything else durable");
				expect(MEMORY_APPLY_UNDO_WINDOW_MS).toBe(30 * 24 * 60 * 60 * 1000);

				const mem = yield* createMemoryController([], {
					tombstoneStore: createInMemoryTombstoneStore(),
				});
				const applied = yield* mem.applyEdit({
					memoryId: "m1",
					expectedRevision: 0,
					next: {
						subject: "Tea",
						text: "Prefers Earl Grey",
						category: "preference",
						privacy: "normal",
						tags: ["food"],
					},
				});
				yield* mem.forgetHard("m1");
				const undoExit = yield* Effect.exit(mem.undoApply(applied.undoId));
				expect(Exit.isFailure(undoExit)).toBe(true);
				const reimport = yield* mem.importBulk({
					provenance: "import-v1",
					lines: [
						{
							lineNumber: 1,
							entry: {
								memoryId: "m1",
								subject: "Tea",
								text: "Attempted resurrection",
								category: "preference",
								privacy: "normal",
								tags: [],
							},
						},
						{ lineNumber: 2, error: "Skipped secret" },
					],
				});
				expect(reimport.skippedTombstoned).toEqual(["m1"]);
				expect(reimport.lineErrors.length).toBe(1);

				const space = { title: "Home Pantry", slug: "home-pantry" };
				expect(defaultSpaceRefreshPrompt(space)).toBe(
					'Refresh the "Home Pantry" Space (home-pantry) from its latest SQLite rows and update the board.',
				);
				expect(buildSpaceRefreshSubmission(space, "Custom owner prompt")).toBe(
					"Custom owner prompt",
				);

				const pkLess = buildSpaceSqlRowIdentity(
					[
						{ name: "item", declaredType: "TEXT", primaryKey: false },
						{ name: "qty", declaredType: "INTEGER", primaryKey: false },
					],
					{ item: "beans", qty: "3" },
					0,
				);
				expect(pkLess.hasPrimaryKey).toBe(false);
				expect(pkLess.values.qty).toBe(3);

				const rawSql = "  UPDATE   pantry SET qty = qty + 1 WHERE item = ?  ";
				const mut1 = createSpaceSqlMutationRequest({
					hostId: "h1",
					spaceSlug: "home-pantry",
					rawSql,
					params: ["beans"],
				});
				expect(mut1.rawSql).toBe(rawSql);
				const mutRetry = createSpaceSqlMutationRequest({
					hostId: "h1",
					spaceSlug: "home-pantry",
					rawSql,
					params: ["beans"],
					existingFingerprint: mut1.mutationFingerprint,
				});
				expect(mutRetry.mutationFingerprint).toBe(mut1.mutationFingerprint);

				let q = createQuestionnaireState({
					interactionId: "q1",
					hostId: "h1",
					threadId: "t1",
					steps: [
						{
							id: "s1",
							title: "Step 1",
							fields: [
								{
									id: "env",
									label: "Environment",
									required: true,
									kind: "single",
									options: ["prod", "staging"],
								},
							],
						},
						{
							id: "s2",
							title: "Step 2",
							fields: [{ id: "notes", label: "Notes", required: false, kind: "text" }],
						},
					],
				});
				q = advanceQuestionnaireStep(q);
				expect(q.currentStepIndex).toBe(0);
				expect(q.errors.env).toBeDefined();
				q = setQuestionnaireAnswer(q, "env", "staging");
				q = advanceQuestionnaireStep(q);
				expect(q.currentStepIndex).toBe(1);
				const intent = yield* buildQuestionnaireSubmitIntent(q, "qi-1");
				expect(intent.operationKind).toBe("interaction.answer");
			}),
		);
	});

	test("All 16 Settings screens, Validation.make, Schema.Redacted, minor-unit currency, and host-switch probe invalidation", async () => {
		expect(SETTINGS_SCREEN_IDS.length).toBe(16);
		expect(Object.keys(SETTINGS_SCREEN_REGISTRY).length).toBe(16);

		const genState = GeneralSettingsValidation.change(
			GeneralSettingsValidation.init({ hubUrl: "", notificationFoldThreshold: "1" }),
			"notificationFoldThreshold",
			"0",
		);
		expect(GeneralSettingsValidation.validate(genState).fields.notificationFoldThreshold._tag).toBe(
			"Invalid",
		);

		const payState = PaymentSettingsValidation.change(
			PaymentSettingsValidation.init({ currencyCode: "USD", dailyBudgetMinorUnits: "500" }),
			"dailyBudgetMinorUnits",
			"-1",
		);
		expect(PaymentSettingsValidation.validate(payState).fields.dailyBudgetMinorUnits._tag).toBe(
			"Invalid",
		);

		const keeperState = KeeperDepositValidation.change(
			KeeperDepositValidation.init({ providerId: "aws", providerKey: Redacted.make("") }),
			"providerKey",
			Redacted.make("x".repeat(8193)),
		);
		expect(KeeperDepositValidation.validate(keeperState).fields.providerKey._tag).toBe("Invalid");

		const toolSecState = ToolSecretValidation.change(
			ToolSecretValidation.init({ secretName: "API_TOKEN", secretValue: Redacted.make("") }),
			"secretValue",
			Redacted.make("tok_123"),
		);
		expect(ToolSecretValidation.validate(toolSecState).fields.secretValue._tag).toBe("Valid");

		expect(formatMinorUnits(1250, "usd")).toBe("USD 12.50");
		expect(formatMinorUnits(500, "jpy")).toBe("JPY 500");
		expect(await Effect.runPromise(parseDisplayCurrencyToMinorUnits("19.99", "USD"))).toBe(1999);
		expect(SETUP_ERROR_MESSAGES.hostInvitationExpired).toBe("The host invitation expired.");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const readGuard = yield* Effect.exit(
						assertProjectReadBeforeWrite({
							hasReadProject: false,
							expectedVersion: 1,
							currentVersion: 1,
						}),
					);
					expect(Exit.isFailure(readGuard)).toBe(true);
					if (Exit.isFailure(readGuard)) {
						expect(String(readGuard.cause)).toContain(READ_PROJECT_BEFORE_WRITE_MESSAGE);
					}

					const probeGate = yield* Deferred.make<void>();
					let host1Aborted = false;
					const probes = yield* createSettingsProbeCoordinator("host-1");
					yield* probes.runProbe({
						hostId: "host-1",
						kind: "ToolServerProbe",
						inputs: { url: "https://mcp.local" },
						execute: (signal) =>
							Effect.gen(function* () {
								signal.addEventListener("abort", () => {
									host1Aborted = true;
								});
								yield* Deferred.await(probeGate);
								return { ok: true };
							}),
					});
					yield* Effect.yieldNow;
					yield* probes.setActiveHost("host-2");
					yield* Deferred.succeed(probeGate, undefined);
					yield* Effect.yieldNow;
					expect(host1Aborted).toBe(true);
					expect((yield* SubscriptionRef.get(probes.state)).get("ToolServerProbe")?.status).toBe(
						"cancelled",
					);
				}),
			),
		);
	});
});

describe("EffectPresentationSession Cross-Frontend Bridge (ADR-E04)", () => {
	test("handles query-only updates, IME stale FieldPatch rebasing, concurrent submit deduplication, backpressure receipt preservation, lost-patch resync, and ResourceHandle revocation", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const persistedEvents = new Map<string, string>();
				const session = yield* createEffectPresentationSession({
					windowId: "swift-win-1",
					accountId: "acc-1",
					maxPendingBytes: 600,
					persistedEventMap: persistedEvents,
				});

				const { opened, snapshot } = yield* session.handshake({
					_tag: "Hello",
					major: BRIDGE_PROTOCOL_MAJOR,
					minor: 0,
					target: "swiftui",
					capabilities: [
						"query-patch.v1",
						"ime-rebase.v1",
						"resource-handle.v1",
						"durable-submit.v1",
					],
				});
				expect(opened.sessionEpoch).toBe(1);

				let mirror = createBridgeClientMirror();
				mirror = applyBridgeFrameToMirror(mirror, opened).mirror;
				mirror = applyBridgeFrameToMirror(mirror, snapshot).mirror;
				yield* session.drainOutbound();

				const qPatch = yield* session.pushQueryUpdate("usage:h1", { tokens: 1200 });
				expect(qPatch._tag).toBe("Patch");
				mirror = applyBridgeFrameToMirror(mirror, qPatch).mirror;
				expect(mirror.queries["usage:h1"]).toEqual({ tokens: 1200 });

				const edit1 = applyLocalClientFieldEdit(mirror, "composer", "nihon", true);
				mirror = edit1.mirror;
				const edit2 = applyLocalClientFieldEdit(mirror, "composer", "nihongo", true);
				mirror = edit2.mirror;

				const stalePatch = yield* session.pushExternalFieldPatch("composer", "server-old");
				if (stalePatch._tag === "Patch") {
					mirror = applyBridgeFrameToMirror(mirror, stalePatch).mirror;
				}
				expect(mirror.fields.composer?.value).toBe("nihongo");
				expect(mirror.fields.composer?.composing).toBe(true);

				const compEnd = applyLocalClientCompositionEnd(mirror, "composer", "日本語");
				mirror = compEnd.mirror;
				const ackFrames = yield* session.handleEvent({
					_tag: "CompositionEnd",
					eventId: "ev-ime-1",
					fieldId: "composer",
					value: "日本語",
					localEditSeq: compEnd.localEditSeq,
				});
				for (const frame of ackFrames) {
					mirror = applyBridgeFrameToMirror(mirror, frame).mirror;
				}
				expect(mirror.fields.composer?.value).toBe("日本語");
				expect(mirror.fields.composer?.composing).toBe(false);

				let submitExecutions = 0;
				const submitHandler = {
					execute: () =>
						Effect.sync(() => {
							submitExecutions++;
							return { status: "applied" as const, createdId: "thr-99" };
						}),
				};
				const sub1 = yield* session.handleEvent(
					{
						_tag: "SubmitIntent",
						eventId: "ev-sub-1",
						operationKind: "thread.create",
						targetKey: "loc:1",
						payload: { text: "hello" },
					},
					submitHandler,
				);
				const sub2 = yield* session.handleEvent(
					{
						_tag: "SubmitIntent",
						eventId: "ev-sub-1",
						operationKind: "thread.create",
						targetKey: "loc:1",
						payload: { text: "hello" },
					},
					submitHandler,
				);
				expect(submitExecutions).toBe(1);
				expect(sub1[0]?._tag).toBe("CommandReceipt");
				expect(sub2[0]?._tag).toBe("CommandReceipt");
				if (sub1[0]?._tag === "CommandReceipt" && sub2[0]?._tag === "CommandReceipt") {
					expect(sub1[0].requestId).toBe(sub2[0].requestId);
				}

				const lostGapResult = applyBridgeFrameToMirror(mirror, {
					_tag: "Patch",
					sessionEpoch: mirror.sessionEpoch,
					baseRev: mirror.rev + 5,
					rev: mirror.rev + 6,
					ops: [{ op: "route", routeHref: "/today" }],
				});
				expect(lostGapResult.mirror.needsResync).toBe(true);
				expect(lostGapResult.requestResync?._tag).toBe("RequestResync");

				if (lostGapResult.requestResync) {
					const resyncFrames = yield* session.handleEvent(lostGapResult.requestResync);
					expect(resyncFrames[0]?._tag).toBe("Snapshot");
					if (resyncFrames[0]) {
						mirror = applyBridgeFrameToMirror(lostGapResult.mirror, resyncFrames[0]).mirror;
						expect(mirror.needsResync).toBe(false);
					}
				}

				yield* session.drainOutbound();
				yield* session.handleEvent({
					_tag: "SubmitIntent",
					eventId: "ev-bp-receipt",
					operationKind: "mutation",
					targetKey: "k1",
					payload: { x: 1 },
				});
				yield* session.pushQueryUpdate("huge", "x".repeat(1200));
				const drained = yield* session.drainOutbound();
				expect(drained.some((f) => f._tag === "CommandReceipt")).toBe(true);
				expect(drained.some((f) => f._tag === "ResyncRequired")).toBe(true);

				yield* session.handleEvent({
					_tag: "OpenResource",
					handleId: "pty-1",
					kind: "pty",
					params: { cols: 120, rows: 40 },
				});
				const revoked = yield* session.revokeSessionResources();
				expect(revoked.length).toBe(1);
				expect(revoked[0]?.state).toBe("revoked");
			}),
		);
	});
});

describe("R5-Review-UiLogic regression invariants (all 13 findings)", () => {
	test("P0-1: 8 overlapping taps commit 1 row, replaying coalesced tap B after applied creates 0 rows, and replaying tap A while repeat C is in-flight returns tap A's requestId", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const scope = { accountId: "acc-p01", principalId: "pr-p01" };
				const persistence = yield* createVolatileClientPersistence();
				const baseOutbox = yield* createDurableOutbox(scope, persistence);
				let pauseEnqueueGate: Deferred.Deferred<void> | null = null;
				let enteredEnqueueGate: Deferred.Deferred<void> | null = null;
				const outbox = {
					...baseOutbox,
					enqueue: (input: Parameters<typeof baseOutbox.enqueue>[0]) =>
						Effect.gen(function* () {
							if (enteredEnqueueGate) {
								yield* Deferred.succeed(enteredEnqueueGate, undefined);
							}
							if (pauseEnqueueGate) {
								yield* Deferred.await(pauseEnqueueGate);
							}
							return yield* baseOutbox.enqueue(input);
						}),
				};
				const coord = yield* createDurableReceiptCoordinator({ scope, persistence, outbox });
				const baseIntent = {
					hostId: "host-1",
					threadId: "thr-1",
					operationKind: "mutation" as const,
					payload: { op: "add", amount: 1 },
					targetKey: "same-target",
				};

				const tapIds = [
					"tap-0",
					"tap-1",
					"tap-2",
					"tap-3",
					"tap-4",
					"tap-5",
					"tap-6",
					"tap-7",
				] as const;
				pauseEnqueueGate = yield* Deferred.make<void>();
				const burstFiber = yield* Effect.forkChild(
					Effect.all(
						tapIds.map((clientIntentId) =>
							coord.submitDurableIntent({ ...baseIntent, clientIntentId }),
						),
						{ concurrency: "unbounded" },
					),
				);
				yield* Effect.yieldNow;
				yield* Deferred.succeed(pauseEnqueueGate, undefined);
				pauseEnqueueGate = null;
				const concurrent = yield* Fiber.join(burstFiber);

				expect(concurrent.filter((r) => !r.deduplicated).length).toBe(1);
				expect(concurrent.filter((r) => r.deduplicated).length).toBe(7);
				expect(new Set(concurrent.map((r) => r.requestId)).size).toBe(1);
				expect((yield* persistence.listOutbox(scope)).length).toBe(1);

				const firstRequestId = concurrent[0]?.requestId ?? "";
				yield* baseOutbox.observeReceipt({
					requestId: firstRequestId,
					source: "wire",
					status: "applied",
				});

				const winnerIndex = concurrent.findIndex((r) => !r.deduplicated);
				const winnerIntentId = tapIds[winnerIndex] ?? "tap-0";
				const coalescedIntentId = tapIds[winnerIndex === 0 ? 1 : 0] ?? "tap-1";

				const replayCoalescedB = yield* coord.submitDurableIntent({
					...baseIntent,
					clientIntentId: coalescedIntentId,
				});
				expect(replayCoalescedB.deduplicated).toBe(true);
				expect(replayCoalescedB.requestId).toBe(firstRequestId);
				expect(replayCoalescedB.receipt.status).toBe("applied");
				expect((yield* persistence.listOutbox(scope)).length).toBe(1);

				enteredEnqueueGate = yield* Deferred.make<void>();
				pauseEnqueueGate = yield* Deferred.make<void>();
				const repeatCFiber = yield* Effect.forkChild(
					coord.submitDurableIntent({
						...baseIntent,
						clientIntentId: "tap-fresh-c",
					}),
				);
				yield* Deferred.await(enteredEnqueueGate);
				enteredEnqueueGate = null;

				const replayWinnerWhileCPending = yield* coord.submitDurableIntent({
					...baseIntent,
					clientIntentId: winnerIntentId,
				});
				expect(replayWinnerWhileCPending.deduplicated).toBe(true);
				expect(replayWinnerWhileCPending.requestId).toBe(firstRequestId);
				expect(replayWinnerWhileCPending.receipt.status).toBe("applied");

				const replayCoalescedWhileCPending = yield* coord.submitDurableIntent({
					...baseIntent,
					clientIntentId: coalescedIntentId,
				});
				expect(replayCoalescedWhileCPending.deduplicated).toBe(true);
				expect(replayCoalescedWhileCPending.requestId).toBe(firstRequestId);
				expect(replayCoalescedWhileCPending.receipt.status).toBe("applied");

				yield* Deferred.succeed(pauseEnqueueGate, undefined);
				pauseEnqueueGate = null;
				const repeatC = yield* Fiber.join(repeatCFiber);
				expect(repeatC.deduplicated).toBe(false);
				expect(repeatC.requestId).not.toBe(firstRequestId);
				expect(replayWinnerWhileCPending.requestId).not.toBe(repeatC.requestId);
				expect((yield* persistence.listOutbox(scope)).length).toBe(2);
			}),
		);
	});

	test("P0-2 & P1-5: bridge single-flight concurrency, receipt replay preservation, handlerless recovery, reopen durability, IME snapshot preservation, and bounded backpressure", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sharedStore = createInMemoryBridgeEventStore();
				const hello = {
					_tag: "Hello" as const,
					major: BRIDGE_PROTOCOL_MAJOR,
					minor: 0,
					target: "swiftui" as const,
					capabilities: ["durable-submit.v1"],
				};
				const ses1 = yield* createEffectPresentationSession({
					windowId: "w-p02",
					accountId: "a-p02",
					eventStore: sharedStore,
				});
				yield* ses1.handshake(hello);
				yield* ses1.drainOutbound();

				let executions = 0;
				const handlerGate = yield* Deferred.make<void>();
				const slowHandler = {
					execute: () =>
						Effect.gen(function* () {
							yield* Deferred.await(handlerGate);
							executions++;
							return { status: "applied" as const, createdId: `thr-${executions}` };
						}),
				};
				const submitEv = {
					_tag: "SubmitIntent" as const,
					eventId: "ev-race-1",
					operationKind: "thread.create",
					targetKey: "loc:race",
					payload: { text: "once" },
				};

				const raceFiber = yield* Effect.forkChild(
					Effect.all(
						[ses1.handleEvent(submitEv, slowHandler), ses1.handleEvent(submitEv, slowHandler)],
						{
							concurrency: "unbounded",
						},
					),
				);
				yield* Effect.yieldNow;
				yield* Deferred.succeed(handlerGate, undefined);
				const [r1, r2] = yield* Fiber.join(raceFiber);
				expect(executions).toBe(1);
				expect(r1[0]?._tag).toBe("CommandReceipt");
				expect(r2[0]?._tag).toBe("CommandReceipt");
				if (r1[0]?._tag === "CommandReceipt" && r2[0]?._tag === "CommandReceipt") {
					expect(r1[0].status).toBe("applied");
					expect(r1[0].createdId).toBe("thr-1");
					expect(r2[0].status).toBe("applied");
					expect(r2[0].createdId).toBe("thr-1");
					expect(r2[0].requestId).toBe(r1[0].requestId);
				}

				const replayAfter = yield* ses1.handleEvent(submitEv, slowHandler);
				expect(executions).toBe(1);
				if (replayAfter[0]?._tag === "CommandReceipt") {
					expect(replayAfter[0].status).toBe("applied");
					expect(replayAfter[0].createdId).toBe("thr-1");
				}

				const reopened = yield* createEffectPresentationSession({
					windowId: "w-p02",
					accountId: "a-p02",
					eventStore: sharedStore,
				});
				yield* reopened.handshake(hello);
				const replayReopened = yield* reopened.handleEvent(submitEv, slowHandler);
				expect(executions).toBe(1);
				if (replayReopened[0]?._tag === "CommandReceipt") {
					expect(replayReopened[0].status).toBe("applied");
					expect(replayReopened[0].createdId).toBe("thr-1");
				}

				const evHandlerless = { ...submitEv, eventId: "ev-handlerless" };
				const beforeHandler = yield* reopened.handleEvent(evHandlerless);
				if (beforeHandler[0]?._tag === "CommandReceipt") {
					expect(beforeHandler[0].status).toBe("queued");
				}
				const fastHandler = {
					execute: () =>
						Effect.sync(() => {
							executions++;
							return { status: "applied" as const, createdId: `thr-${executions}` };
						}),
				};
				const afterHandler = yield* reopened.handleEvent(evHandlerless, fastHandler);
				expect(executions).toBe(2);
				if (afterHandler[0]?._tag === "CommandReceipt") {
					expect(afterHandler[0].status).toBe("applied");
					expect(afterHandler[0].createdId).toBe("thr-2");
				}

				const mirrorWithDraft = applyLocalClientFieldEdit(
					createBridgeClientMirror(),
					"composer",
					"unsent IME draft",
					true,
				).mirror;
				const emptyServerSnap = yield* SubscriptionRef.get(reopened.snapshotRef);
				const afterResync = applyBridgeFrameToMirror(mirrorWithDraft, emptyServerSnap).mirror;
				expect(afterResync.fields.composer?.value).toBe("unsent IME draft");
				expect(afterResync.fields.composer?.composing).toBe(true);

				const bounded = yield* createEffectPresentationSession({
					windowId: "w-bp-spool",
					accountId: "a-bp-spool",
					maxPendingBytes: 200,
					eventStore: createInMemoryBridgeEventStore(),
				});
				yield* bounded.handshake(hello);
				yield* bounded.drainOutbound();
				for (let i = 0; i < 30; i++) {
					yield* bounded.handleEvent({ ...submitEv, eventId: `bp-${i}` }, fastHandler);
				}
				expect(yield* bounded.pendingBytes()).toBeLessThanOrEqual(200);
				const drainedReceipts: string[] = [];
				while (true) {
					const batch = yield* bounded.drainOutbound();
					if (batch.length === 0) break;
					expect(new TextEncoder().encode(JSON.stringify(batch)).byteLength).toBeLessThanOrEqual(
						200,
					);
					for (const frame of batch) {
						if (frame._tag === "CommandReceipt") drainedReceipts.push(frame.eventId);
					}
				}
				expect(drainedReceipts.length).toBe(30);
				expect(drainedReceipts[0]).toBe("bp-0");
				expect(drainedReceipts[29]).toBe("bp-29");

				const blocking = yield* createEffectPresentationSession({
					windowId: "w-bp-block",
					accountId: "a-bp-block",
					maxPendingBytes: 200,
					blockOnBackpressure: true,
					eventStore: createInMemoryBridgeEventStore(),
				});
				yield* blocking.handshake(hello);
				yield* blocking.drainOutbound();
				const producedGates = [
					yield* Deferred.make<void>(),
					yield* Deferred.make<void>(),
					yield* Deferred.make<void>(),
				] as const;
				let produced = 0;
				const producerFiber = yield* Effect.forkChild(
					Effect.forEach(
						[0, 1, 2] as const,
						(i) =>
							blocking.handleEvent({ ...submitEv, eventId: `blk-${i}` }, fastHandler).pipe(
								Effect.tap(() =>
									Effect.gen(function* () {
										produced++;
										yield* Deferred.succeed(producedGates[i], undefined);
									}),
								),
							),
						{ discard: true },
					),
				);
				yield* Deferred.await(producedGates[0]);
				yield* Effect.yieldNow;
				expect(produced).toBe(1);
				expect(yield* blocking.pendingBytes()).toBeLessThanOrEqual(200);

				const received: string[] = [];
				const drainBatch = Effect.gen(function* () {
					const batch = yield* blocking.drainOutbound();
					for (const frame of batch) {
						if (frame._tag === "CommandReceipt") received.push(frame.eventId);
					}
				});

				yield* drainBatch;
				yield* Deferred.await(producedGates[1]);
				expect(produced).toBe(2);
				expect(yield* blocking.pendingBytes()).toBeLessThanOrEqual(200);

				yield* drainBatch;
				yield* Deferred.await(producedGates[2]);
				expect(produced).toBe(3);

				yield* drainBatch;
				yield* Fiber.join(producerFiber);
				expect(received).toEqual(["blk-0", "blk-1", "blk-2"]);

				const sharedPersistedMap = new Map<string, string>();
				const mapSes1 = yield* createEffectPresentationSession({
					windowId: "w-map-1",
					accountId: "a-map",
					persistedEventMap: sharedPersistedMap,
				});
				const mapSes2 = yield* createEffectPresentationSession({
					windowId: "w-map-2",
					accountId: "a-map",
					persistedEventMap: sharedPersistedMap,
				});
				yield* mapSes1.handshake(hello);
				yield* mapSes2.handshake(hello);
				let mapExecutions = 0;
				const mapGate = yield* Deferred.make<void>();
				const sharedMapHandler = {
					execute: () =>
						Effect.gen(function* () {
							yield* Deferred.await(mapGate);
							mapExecutions++;
							return { status: "applied" as const, createdId: `thr-map-${mapExecutions}` };
						}),
				};
				const mapSubmitEv = {
					_tag: "SubmitIntent" as const,
					eventId: "ev-shared-map-1",
					operationKind: "thread.create",
					targetKey: "loc:map",
					payload: { text: "shared map" },
				};
				const mapRace = yield* Effect.forkChild(
					Effect.all(
						[
							mapSes1.handleEvent(mapSubmitEv, sharedMapHandler),
							mapSes2.handleEvent(mapSubmitEv, sharedMapHandler),
						],
						{ concurrency: "unbounded" },
					),
				);
				yield* Effect.yieldNow;
				yield* Deferred.succeed(mapGate, undefined);
				const [mr1, mr2] = yield* Fiber.join(mapRace);
				expect(mapExecutions).toBe(1);
				if (mr1[0]?._tag === "CommandReceipt" && mr2[0]?._tag === "CommandReceipt") {
					expect(mr1[0].status).toBe("applied");
					expect(mr1[0].createdId).toBe("thr-map-1");
					expect(mr2[0].status).toBe("applied");
					expect(mr2[0].createdId).toBe("thr-map-1");
					expect(mr2[0].requestId).toBe(mr1[0].requestId);
				}

				const serializedEntries = JSON.parse(
					JSON.stringify(Array.from(sharedPersistedMap.entries())),
				) as [string, string][];
				const hydratedMap = new Map<string, string>(serializedEntries);
				const reopenedFromSerialized = yield* createEffectPresentationSession({
					windowId: "w-map-3",
					accountId: "a-map",
					persistedEventMap: hydratedMap,
				});
				yield* reopenedFromSerialized.handshake(hello);
				const replayedHydrated = yield* reopenedFromSerialized.handleEvent(
					mapSubmitEv,
					sharedMapHandler,
				);
				expect(mapExecutions).toBe(1);
				expect(replayedHydrated[0]?._tag).toBe("CommandReceipt");
				if (replayedHydrated[0]?._tag === "CommandReceipt") {
					expect(replayedHydrated[0].status).toBe("applied");
					expect(replayedHydrated[0].createdId).toBe("thr-map-1");
				}

				const baseOverlapStore = createInMemoryBridgeEventStore();
				const handlerlessEnteredSet = yield* Deferred.make<void>();
				const releaseHandlerlessSet = yield* Deferred.make<void>();
				let gatedOnce = false;
				const slowOverlapStore = {
					get: baseOverlapStore.get,
					set: (record: Parameters<typeof baseOverlapStore.set>[0]) =>
						Effect.gen(function* () {
							if (!record.executed && !gatedOnce) {
								gatedOnce = true;
								yield* Deferred.succeed(handlerlessEnteredSet, undefined);
								yield* Deferred.await(releaseHandlerlessSet);
							}
							yield* baseOverlapStore.set(record);
						}),
				};
				const ovSes1 = yield* createEffectPresentationSession({
					windowId: "w-ov-1",
					accountId: "a-ov",
					eventStore: slowOverlapStore,
				});
				const ovSes2 = yield* createEffectPresentationSession({
					windowId: "w-ov-2",
					accountId: "a-ov",
					eventStore: slowOverlapStore,
				});
				yield* ovSes1.handshake(hello);
				yield* ovSes2.handshake(hello);
				let overlapExecutions = 0;
				const overlapEv = {
					_tag: "SubmitIntent" as const,
					eventId: "ev-overlap-1",
					operationKind: "thread.create",
					targetKey: "loc:ov",
					payload: { text: "overlap" },
				};
				const handlerlessFiber = yield* Effect.forkChild(ovSes1.handleEvent(overlapEv));
				yield* Deferred.await(handlerlessEnteredSet);
				const handlerBearingFiber = yield* Effect.forkChild(
					ovSes2.handleEvent(overlapEv, {
						execute: () =>
							Effect.sync(() => {
								overlapExecutions++;
								return { status: "applied" as const, createdId: "thr-overlap-1" };
							}),
					}),
				);
				yield* Effect.yieldNow;
				yield* Deferred.succeed(releaseHandlerlessSet, undefined);
				const [hlFrames, hbFrames] = yield* Effect.all([
					Fiber.join(handlerlessFiber),
					Fiber.join(handlerBearingFiber),
				]);
				expect(overlapExecutions).toBe(1);
				expect(hlFrames[0]?._tag).toBe("CommandReceipt");
				expect(hbFrames[0]?._tag).toBe("CommandReceipt");
				if (hlFrames[0]?._tag === "CommandReceipt" && hbFrames[0]?._tag === "CommandReceipt") {
					expect(hlFrames[0].status).toBe("queued");
					expect(hbFrames[0].status).toBe("applied");
					expect(hbFrames[0].createdId).toBe("thr-overlap-1");
					expect(hbFrames[0].requestId).toBe(hlFrames[0].requestId);
				}

				const verboseErrorReason = `upstream_error:${"E".repeat(440)}`;
				const failingHandler = {
					execute: () =>
						Effect.succeed({
							status: "failed" as const,
							reason: verboseErrorReason,
						}),
				};
				for (const blockOnBackpressure of [false, true] as const) {
					const tightSession = yield* createEffectPresentationSession({
						windowId: `w-tight-${blockOnBackpressure ? "block" : "nonblock"}`,
						accountId: "a-tight",
						maxPendingBytes: 200,
						blockOnBackpressure,
						eventStore: createInMemoryBridgeEventStore(),
					});
					yield* tightSession.handshake(hello);
					yield* tightSession.drainOutbound();
					const errFrames = yield* tightSession.handleEvent(
						{
							_tag: "SubmitIntent",
							eventId: `ev-big-err-${blockOnBackpressure ? "b" : "nb"}`,
							operationKind: "mutation",
							targetKey: "k-big",
							payload: { x: 1 },
						},
						failingHandler,
					);
					expect(yield* tightSession.pendingBytes()).toBeLessThanOrEqual(200);
					expect(errFrames[0]?._tag).toBe("CommandReceipt");
					if (errFrames[0]?._tag === "CommandReceipt") {
						expect(errFrames[0].status).toBe("failed");
						expect(
							new TextEncoder().encode(JSON.stringify(errFrames[0])).byteLength,
						).toBeLessThanOrEqual(200);
						if (errFrames[0].reason !== undefined) {
							expect(errFrames[0].reason.endsWith("…")).toBe(true);
						}
					}
					const drainedErr = yield* tightSession.drainOutbound();
					expect(drainedErr.length).toBe(1);
					expect(
						new TextEncoder().encode(JSON.stringify(drainedErr)).byteLength,
					).toBeLessThanOrEqual(200);
					expect(yield* tightSession.pendingBytes()).toBe(0);
				}
			}),
		);
	});

	test("P1-1: all 10 action builders emit registered SSP methods that decode cleanly through @hudson/protocol/ssp", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const threadId = `thr_${"0".repeat(26)}`;
				const hostA = `host_${"a".repeat(26)}`;
				const hostB = `host_${"b".repeat(26)}`;
				const interactionId = `int_${"0".repeat(26)}`;
				const migrationId = "mig_018f0000-0000-7000-8000-000000000001";

				const packets = yield* Effect.all([
					buildRegeneratePacket({
						hostId: hostA,
						threadId,
						conversationId: "1",
						targetOpenerEntryId: "2",
						branchId: "b",
						turnOpenedByInput: true,
						turnSettled: true,
						threadRunning: false,
						activeBranchReady: true,
					}),
					buildRewindPacket({
						hostId: hostA,
						threadId,
						conversationId: "1",
						entryId: "2",
						checkpointMode: "conversation_only",
						expectedHistoryGeneration: 1,
						threadRunning: false,
					}),
					buildForkPacket({
						hostId: hostA,
						sourceThreadId: threadId,
						conversationId: "1",
						entryId: "2",
						lineage: [],
					}),
					buildInterruptPacket({
						hostId: hostA,
						threadId,
						runId: "r",
						queuePolicy: "keep",
					}),
					buildContinuePacket({
						hostId: hostA,
						threadId,
						lastFailedRunId: "r",
						stopReason: "length",
						threadRunning: false,
						isNewestRun: true,
					}),
					buildToolStopPacket({
						hostId: hostA,
						threadId,
						conversationId: "1",
						taskId: "1",
						callId: "call-1",
						supportsToolStop: true,
					}),
					buildHostHaltPacket({
						hostId: hostA,
						accountId: "a1",
						haltCascadeRevision: 1,
						ownerSurfaceAuthenticated: true,
					}),
					buildInteractionAnswerPacket({
						hostId: hostA,
						threadId,
						interactionId,
						displayedRevision: 1,
						currentRevision: 1,
						alreadyAnswered: false,
						resolution: "deny",
					}),
					buildInteractionAnswerPacket({
						hostId: hostA,
						threadId,
						interactionId,
						displayedRevision: 2,
						currentRevision: 2,
						alreadyAnswered: false,
						resolution: "answer",
						answerPayload: { env: "staging" },
					}),
					buildPaymentAnswerPacket({
						hostId: hostA,
						threadId,
						interactionId,
						displayedRevision: 1,
						decision: "approve",
						maskedInstrument: "card",
						amountMinorUnits: 200,
						currencyCode: "USD",
						termsDigest: "d",
						checkoutEvidenceId: "x",
					}),
					buildMovePacket({
						phase: "plan",
						threadId,
						sourceHostId: hostA,
						targetHostId: hostB,
						migrationId,
						placementEpoch: 1,
						nonce: "n",
					}),
					buildMovePacket({
						phase: "commit",
						threadId,
						sourceHostId: hostA,
						targetHostId: hostB,
						migrationId,
						placementEpoch: 1,
						nonce: "n",
					}),
					buildMovePacket({
						phase: "cancel",
						threadId,
						sourceHostId: hostA,
						targetHostId: hostB,
						migrationId,
						placementEpoch: 1,
						nonce: "n",
					}),
				]);

				for (const packet of packets) {
					const desc = sspMethodTable[packet.method];
					expect(desc).toBeDefined();
					const decoded = Schema.decodeUnknownSync(desc.params as Schema.Decoder<unknown, never>)(
						packet.params,
					);
					expect(decoded).toBeDefined();
					expect("method" in packet.params).toBe(false);
					expect("requestId" in packet.params).toBe(false);
				}
			}),
		);
	});

	test("P1-2: first-thread draft retains attachment metadata and rejects navigation from unrelated requestId", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const scope = { accountId: "acc-p12", principalId: "pr-p12" };
				const persistence = yield* createVolatileClientPersistence();
				const outbox = yield* createDurableOutbox(scope, persistence);
				const coord = yield* createDurableReceiptCoordinator({ scope, persistence, outbox });
				const fore = { windowId: "w", routeHref: "/new", draftRevision: 1 };
				const attachment = { attachmentId: "att-1", name: "spec.txt", blobHash: "hash-1" };

				const first = yield* coord.submitFirstThreadDraft({
					clientIntentId: "first-1",
					hostId: "host-1",
					localId: "loc-first",
					draftThreadKey: "_new_",
					draftRevision: 1,
					expectedConflictSignature: "sig",
					attachments: [attachment],
					payload: { text: "hello" },
					foreground: fore,
				});
				const parsedPayload = JSON.parse(first.commit.record.payloadJson) as {
					readonly text: string;
					readonly attachments?: readonly {
						readonly attachmentId: string;
						readonly blobHash: string;
					}[];
				};
				expect(parsedPayload.text).toBe("hello");
				expect(parsedPayload.attachments).toEqual([attachment]);

				const unrelatedNav = evaluateForegroundNavigation({
					tracked: {
						requestId: first.commit.requestId,
						originating: fore,
						optimisticNavHref: null,
					},
					currentForeground: fore,
					receipt: {
						...first.commit.receipt,
						requestId: "different-request-id",
						status: "applied",
						createdId: "thr-unrelated",
					},
				});
				expect(unrelatedNav).toEqual({ action: "noop" });
			}),
		);
	});

	test("P1-3: hard forget purges all prior undo text, persists tombstones across remount, and defeats concurrent import suspended on async tombstoneStore.has", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const tombstoneStore = createInMemoryTombstoneStore();
				const ms = yield* createMemoryController([], { tombstoneStore });
				const base = {
					subject: "Secret",
					text: "first private draft",
					category: "preference" as const,
					privacy: "owner_private" as const,
					tags: [] as const,
				};
				const e1 = yield* ms.applyEdit({ memoryId: "m-priv", expectedRevision: 0, next: base });
				yield* ms.applyEdit({
					memoryId: "m-priv",
					expectedRevision: 1,
					next: { ...base, text: "second private draft" },
				});
				yield* ms.forgetHard("m-priv");

				const afterForget = yield* SubscriptionRef.get(ms.state);
				expect(afterForget.undoRecords).toEqual([]);
				expect(Exit.isFailure(yield* Effect.exit(ms.undoApply(e1.undoId)))).toBe(true);

				const remounted = yield* createMemoryController([], { tombstoneStore });
				const reimport = yield* remounted.importBulk({
					provenance: "backup",
					lines: [{ lineNumber: 1, entry: { ...base, memoryId: "m-priv" } }],
				});
				expect(reimport.importedCount).toBe(0);
				expect(reimport.skippedTombstoned).toEqual(["m-priv"]);

				const raceBacking = createInMemoryTombstoneStore();
				const enteredHasGate = yield* Deferred.make<void>();
				const releaseHasGate = yield* Deferred.make<void>();
				let gateArmed = false;
				let gatedRaceHas = false;
				const slowHasStore = {
					list: raceBacking.list,
					add: raceBacking.add,
					has: (memoryId: string) =>
						Effect.gen(function* () {
							if (gateArmed && memoryId === "m-race" && !gatedRaceHas) {
								gatedRaceHas = true;
								yield* Deferred.succeed(enteredHasGate, undefined);
								yield* Deferred.await(releaseHasGate);
							}
							return yield* raceBacking.has(memoryId);
						}),
				};
				const raceMem = yield* createMemoryController([], { tombstoneStore: slowHasStore });
				yield* raceMem.applyEdit({
					memoryId: "m-race",
					expectedRevision: 0,
					next: { ...base, text: "private edit 1" },
				});
				yield* raceMem.applyEdit({
					memoryId: "m-race",
					expectedRevision: 1,
					next: { ...base, text: "private edit 2" },
				});
				gateArmed = true;
				const importFiber = yield* Effect.forkChild(
					raceMem.importBulk({
						provenance: "concurrent-import",
						lines: [
							{
								lineNumber: 1,
								entry: { ...base, memoryId: "m-race", text: "must-not-resurrect" },
							},
							{
								lineNumber: 2,
								entry: { ...base, memoryId: "m-keep", text: "unrelated-safe" },
							},
						],
					}),
				);
				yield* Deferred.await(enteredHasGate);
				yield* raceMem.forgetHard("m-race");
				yield* Deferred.succeed(releaseHasGate, undefined);
				const raceImportResult = yield* Fiber.join(importFiber);
				const finalRaceState = yield* SubscriptionRef.get(raceMem.state);
				expect(raceImportResult.skippedTombstoned).toEqual(["m-race"]);
				expect(raceImportResult.importedCount).toBe(1);
				expect(finalRaceState.entries.has("m-race")).toBe(false);
				expect(finalRaceState.entries.get("m-keep")?.text).toBe("unrelated-safe");
				expect(finalRaceState.tombstonedIds.has("m-race")).toBe(true);
				expect(finalRaceState.undoRecords).toEqual([]);
			}),
		);
	});

	test("P1-4: B1 history privacy, raw duplicate/empty query preservation, and settings modal snapshot restoration on Back", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const h = yield* createHostHistoryAdapter({ initialHref: "/t/one" });
				yield* h.openSettings("/settings/usage", "launcher");
				yield* h.push("/t/two");
				const back = yield* h.back();
				expect(back.settingsOpen).toBe(true);
				expect(back.background.href).toBe("/t/one");
				expect(back.settingsTriggerId).toBe("launcher");
				const closed = yield* h.closeSettings();
				expect(closed.action).toBe("go");
				expect(closed.focusTargetId).toBe("launcher");
				expect(closed.snapshot.current.href).toBe("/t/one");

				const h2 = yield* createHostHistoryAdapter({
					initialHref: "/chief?text=captured-body&filter=a&filter=b&flag=#foo",
				});
				const opened = yield* h2.openCompactPanel("project", "events");
				expect(opened.snapshot.current.href).toBe(
					"/chief?text=captured-body&filter=a&filter=b&flag=&panel=project&item=events#foo",
				);
				expect(opened.snapshot.current.state.hudsonPanelReturn).toBe(
					"/chief?filter=a&filter=b&flag=#foo",
				);
				expect(opened.snapshot.current.state.hudsonPanelReturn).not.toContain("captured-body");
				const panelClosed = yield* h2.closeCompactPanel();
				expect(panelClosed.action).toBe("back");
				expect(panelClosed.snapshot.current.href).toBe(
					"/chief?text=captured-body&filter=a&filter=b&flag=#foo",
				);
			}),
		);
	});

	test("P1-6: ISO 4217 KWD 3-decimal currency and all 15 Settings screens read through registered methods", async () => {
		expect(currencyMinorExponent("KWD")).toBe(3);
		expect(currencyMinorExponent("BHD")).toBe(3);
		expect(currencyMinorExponent("OMR")).toBe(3);
		expect(currencyMinorExponent("JPY")).toBe(0);
		expect(currencyMinorExponent("USD")).toBe(2);
		expect(formatMinorUnits(1234, "KWD")).toBe("KWD 1.234");
		expect(await Effect.runPromise(parseDisplayCurrencyToMinorUnits("1.234", "KWD"))).toBe(1234);
		expect(
			Exit.isFailure(
				await Effect.runPromiseExit(parseDisplayCurrencyToMinorUnits("1.2345", "KWD")),
			),
		).toBe(true);

		for (const screenId of SETTINGS_SCREEN_IDS) {
			const desc = SETTINGS_SCREEN_REGISTRY[screenId];
			expect(desc.path).toBe(`/settings/${screenId}`);
			if (desc.readMethod !== "device_prefs")
				expect(sspMethodTable[desc.readMethod as keyof typeof sspMethodTable]).toBeDefined();
		}
	});

	test("P1-7: Spaces SQL text edit invalidates prior fingerprint and ReportProof requires authoritative matching receipt", async () => {
		const sql1 = createSpaceSqlMutationRequest({
			hostId: "h",
			spaceSlug: "s",
			rawSql: "UPDATE a SET x=1",
		});
		const sql2 = createSpaceSqlMutationRequest({
			hostId: "h",
			spaceSlug: "s",
			rawSql: "UPDATE a SET x=2",
			existingFingerprint: sql1.mutationFingerprint,
		});
		expect(sql2.mutationFingerprint).not.toBe(sql1.mutationFingerprint);
		expect(sql2.confirmationMatchesExisting).toBe(false);

		await Effect.runPromise(
			Effect.gen(function* () {
				const noReceipt = yield* evaluateReportProofAcceptance({
					projectId: "p",
					workItemId: "w",
					shownRevision: 1,
					currentRevision: 1,
					expectedRowVersion: 1,
					managerClosed: true,
					alreadyAccepted: false,
					networkState: "connected",
				});
				expect(noReceipt.outcome).toBe("sending");

				const mismatchedReceipt = yield* evaluateReportProofAcceptance({
					projectId: "p",
					workItemId: "w",
					shownRevision: 1,
					currentRevision: 1,
					expectedRowVersion: 1,
					managerClosed: true,
					alreadyAccepted: false,
					networkState: "connected",
					receipt: { requestId: "wrong-req", status: "delivered" },
				});
				expect(mismatchedReceipt.outcome).toBe("sending");

				const matchedReceipt = yield* evaluateReportProofAcceptance({
					projectId: "p",
					workItemId: "w",
					shownRevision: 1,
					currentRevision: 1,
					expectedRowVersion: 1,
					managerClosed: true,
					alreadyAccepted: false,
					networkState: "connected",
					receipt: { requestId: noReceipt.packet?.requestId ?? "", status: "applied" },
				});
				expect(matchedReceipt.outcome).toBe("delivered");
			}),
		);
	});

	test("P1-8: F6 cycles monotonically through all 6 landmarks with actionable toast and web rejects Mod+W without surface", () => {
		const allRegions = new Set([
			"toast",
			"sidebar",
			"content",
			"composer",
			"inspector",
			"bottom",
		] as const);
		let current: "toast" | "sidebar" | "content" | "composer" | "inspector" | "bottom" | null =
			null;
		const visited: (string | null)[] = [];
		for (let i = 0; i < 7; i++) {
			current = cycleFocusRegion({
				mountedRegions: allRegions,
				hasActionableToast: true,
				currentRegion: current,
				direction: 1,
			});
			visited.push(current);
		}
		expect(visited).toEqual([
			"toast",
			"sidebar",
			"content",
			"composer",
			"inspector",
			"bottom",
			"toast",
		]);

		const reg = new CommandRegistry("mac");
		reg.register({
			id: "app.custom",
			title: "Custom",
			category: "App",
			run: () => {},
		});
		reg.setOwnerRules([{ key: "Mod+W", command: "app.custom" }]);
		expect(reg.invalidRules.length).toBe(1);
		expect(reg.dispatchKeyEvent({ key: "w", metaKey: true }, INITIAL_COMMAND_CONTEXT, 500)).toEqual(
			{ kind: "unmatched", keystroke: "meta+w" },
		);
	});

	test("P2-1: delayed kind registration flushes across non-active scopes and PanelTabAtomFamily isolates per-tab notifications", async () => {
		const registry = AtomRegistry.make();
		await Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* createPanelDockStore({ atomRegistry: registry });
				const routeA = { pathname: "/t/A", threadId: "A" };
				const routeB = { pathname: "/t/B", threadId: "B" };
				yield* store.bindRoute(routeA, () => {});
				yield* store.openOwner("thread/A", { kind: "late" }, routeA);
				yield* store.bindRoute(routeB, () => {});
				yield* store.registerKind({
					id: "late",
					title: "Late",
					region: "inspector",
					appliesTo: (r) => r.threadId === "A",
				});
				const scopeA = yield* store.getScope("thread/A");
				expect(scopeA.pendingRequest).toBeNull();
				expect(scopeA.tabs.length).toBe(1);
				expect(scopeA.tabs[0]?.kind).toBe("late");

				yield* store.registerKind({
					id: "bottom-log",
					title: "Log",
					region: "bottom",
					appliesTo: () => true,
				});
				let tabAChanges = 0;
				let tabBChanges = 0;
				const unsubTabA = store.atomRegistry.subscribe(
					store.getTabAtom("thread/A", panelTabKey("late")),
					() => {
						tabAChanges++;
					},
				);
				const unsubTabB = store.atomRegistry.subscribe(
					store.getTabAtom("thread/B", panelTabKey("bottom-log")),
					() => {
						tabBChanges++;
					},
				);
				expect(PanelTabAtomFamily).toBeDefined();
				yield* store.openOwner("thread/B", { kind: "bottom-log" }, routeB);
				expect(tabBChanges).toBeGreaterThan(0);
				expect(tabAChanges).toBe(0);
				unsubTabA();
				unsubTabB();
			}),
		);
	});

	test("P2-3: LIFO dialog-over-menu overlay dismissal", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const stack = yield* createOverlayStackPolicy();
				yield* stack.push({
					id: "old-menu",
					kind: "menu",
					triggerId: "menu-trigger",
					modal: false,
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
				yield* stack.push({
					id: "new-dialog",
					kind: "dialog",
					triggerId: "dialog-trigger",
					modal: true,
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
				const firstDismiss = yield* stack.dismissTopmost("escape");
				expect(firstDismiss.dismissed?.id).toBe("new-dialog");
				const secondDismiss = yield* stack.dismissTopmost("escape");
				expect(secondDismiss.dismissed?.id).toBe("old-menu");
			}),
		);
	});

	test("Final sign-off regressions: minimal oversized failure receipt drains without starvation and coalesced tap alias survives coordinator recreation", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				for (const blockOnBackpressure of [false, true] as const) {
					const session = yield* createEffectPresentationSession({
						windowId: `win-oversized-${String(blockOnBackpressure)}`,
						accountId: "acc-oversized",
						maxPendingBytes: 200,
						blockOnBackpressure,
					});
					yield* session.handshake({
						_tag: "Hello",
						major: BRIDGE_PROTOCOL_MAJOR,
						minor: 0,
						target: "swiftui",
						capabilities: ["durable-submit.v1"],
					});
					yield* session.drainOutbound();

					const uuidEventId = "12345678-1234-4123-8123-1234567890ab";
					const longCreatedId = "thr_0123456789abcdef0123456789";
					const oversizedReason = "x".repeat(450);
					const emitted = yield* session.handleEvent(
						{
							_tag: "SubmitIntent",
							eventId: uuidEventId,
							operationKind: "send_message",
							targetKey: "loc:1",
							payload: { text: "hello" },
						},
						{
							execute: () =>
								Effect.succeed({
									status: "failed" as const,
									createdId: longCreatedId,
									reason: oversizedReason,
								}),
						},
					);
					expect(emitted).toHaveLength(1);
					expect(yield* session.pendingBytes()).toBeLessThanOrEqual(200);

					const drained1 = yield* session.drainOutbound();
					expect(drained1).toHaveLength(1);
					expect(drained1[0]?._tag).toBe("CommandReceipt");
					if (drained1[0]?._tag === "CommandReceipt") {
						expect(drained1[0].eventId).toBe(uuidEventId);
						expect(drained1[0].createdId).toBe(longCreatedId);
						expect(drained1[0].status).toBe("failed");
						expect(drained1[0].reason).toBeUndefined();
					}
					expect(yield* session.spooledReceiptCount()).toBe(0);
					expect(yield* session.drainOutbound()).toEqual([]);
				}

				const scope = { accountId: "acc-reopen", principalId: "pr-reopen" };
				const persistence = yield* createVolatileClientPersistence();
				const outbox = yield* createDurableOutbox(scope, persistence);
				const coord1 = yield* createDurableReceiptCoordinator({
					scope,
					persistence,
					outbox,
				});
				const payload = { text: "shared durable tap" };
				const [tapA, tapB] = yield* Effect.all(
					[
						coord1.submitDurableIntent({
							hostId: "host-1",
							threadId: "thr-1",
							operationKind: "mutation",
							targetKey: "same-target",
							clientIntentId: "tap-persist-a",
							payload,
						}),
						coord1.submitDurableIntent({
							hostId: "host-1",
							threadId: "thr-1",
							operationKind: "mutation",
							targetKey: "same-target",
							clientIntentId: "tap-persist-b",
							payload,
						}),
					],
					{ concurrency: "unbounded" },
				);
				expect(tapA.requestId).toBe(tapB.requestId);
				expect((yield* persistence.listOutbox(scope)).length).toBe(1);

				yield* outbox.observeReceipt({
					requestId: tapA.requestId,
					source: "wire",
					status: "applied",
				});

				const coord2 = yield* createDurableReceiptCoordinator({
					scope,
					persistence,
					outbox,
				});
				const replayedB = yield* coord2.submitDurableIntent({
					hostId: "host-1",
					threadId: "thr-1",
					operationKind: "mutation",
					targetKey: "same-target",
					clientIntentId: "tap-persist-b",
					payload,
				});
				expect(replayedB.deduplicated).toBe(true);
				expect(replayedB.requestId).toBe(tapA.requestId);
				expect((yield* persistence.listOutbox(scope)).length).toBe(1);
			}),
		);
	});
});
