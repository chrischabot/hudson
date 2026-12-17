import * as UiAtom from "@effect/ui/UiAtom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as SubscriptionRef from "effect/SubscriptionRef";

const MEDIUM_MIN_WIDTH_PX = 768;
const WIDE_MIN_WIDTH_PX = 1280;
const INSPECTOR_DOCK_OPEN_PX = 900;
const INSPECTOR_DOCK_CLOSE_PX = 876;
export const BOTTOM_DOCK_MIN_HEIGHT_PX = 480;
export const SIDEBAR_OVERLAY_MAX_PX = 848;
const SIDEBAR_MIN_WIDTH_PX = 208;
const SIDEBAR_MAX_WIDTH_PX = 480;
const SIDEBAR_DEFAULT_WIDTH_PX = 274;
export const MAIN_CONTENT_FLOOR_PX = 640;

const SPLIT_STEP_PX = 16;
const SPLIT_MAX_SECONDARY_RATIO = 0.7;
export const INSPECTOR_MIN_PX = 360;
const INSPECTOR_PRIMARY_FLOOR_PX = 360;
const BOTTOM_MIN_PX = 120;
const BOTTOM_PRIMARY_FLOOR_PX = 240;

const PANEL_CLOSED_UNDO_CAP = 10;
export const PANEL_DEFAULT_PARKED_CAP = 6;

const SCROLL_BOTTOM_THRESHOLD_PX = 8;
const SCROLL_PEEK_PX = 64;
const HEIGHT_CACHE_MAX_ENTRIES = 1_000;

export type WidthClass = "compact" | "medium" | "wide";
type InspectorPlacement = "sheet-full" | "sheet-side" | "docked";
type BottomPlacement = "sheet-bottom" | "docked";
type SidebarMode = "compact-sheet" | "overlay" | "reserved-track";
export type PanelRegion = "inspector" | "bottom";
type PanelPresentation = "dock" | "park" | "maximised" | "sheet";

export interface HostViewportFacts {
	readonly viewportWidthPx: number;
	readonly viewportHeightPx: number;
	readonly mainWidthPx: number;
	readonly coarsePointer: boolean;
	readonly safeAreaTopPx: number;
	readonly safeAreaBottomPx: number;
	readonly safeAreaLeftPx: number;
	readonly safeAreaRightPx: number;
	readonly keyboardInsetPx: number;
	readonly reducedMotion: boolean;
}

interface SidebarLayoutSnapshot {
	readonly mode: SidebarMode;
	readonly open: boolean;
	readonly reservedTrackPx: number;
	readonly effectiveWidthPx: number;
	readonly overlayOpen: boolean;
}

export interface ShellLayoutSnapshot {
	readonly widthClass: WidthClass;
	readonly inspectorPlacement: InspectorPlacement;
	readonly bottomPlacement: BottomPlacement;
	readonly sidebar: SidebarLayoutSnapshot;
	readonly mainAvailableWidthPx: number;
	readonly facts: HostViewportFacts;
}

export function defaultViewportFacts(): HostViewportFacts {
	return {
		viewportWidthPx: 1440,
		viewportHeightPx: 900,
		mainWidthPx: 1166,
		coarsePointer: false,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion: false,
	};
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	if (max < min) return min;
	return Math.max(min, Math.min(max, value));
}

export function resolveWidthClass(viewportWidthPx: number): WidthClass {
	if (viewportWidthPx < MEDIUM_MIN_WIDTH_PX) return "compact";
	if (viewportWidthPx < WIDE_MIN_WIDTH_PX) return "medium";
	return "wide";
}

export function resolveInspectorPlacement(
	mainWidthPx: number,
	previous: InspectorPlacement,
	widthClass: WidthClass,
): InspectorPlacement {
	if (widthClass === "compact") return "sheet-full";
	if (
		mainWidthPx >= INSPECTOR_DOCK_OPEN_PX ||
		(previous === "docked" && mainWidthPx >= INSPECTOR_DOCK_CLOSE_PX)
	) {
		return "docked";
	}
	return "sheet-side";
}

function resolveBottomPlacement(
	viewportHeightPx: number,
	keyboardInsetPx: number,
	widthClass: WidthClass,
): BottomPlacement {
	if (widthClass === "compact") return "sheet-bottom";
	const usableHeight = Math.max(0, viewportHeightPx - Math.max(0, keyboardInsetPx));
	return usableHeight >= BOTTOM_DOCK_MIN_HEIGHT_PX ? "docked" : "sheet-bottom";
}

export function resolveSidebarLayout(
	viewportWidthPx: number,
	sidebarOpen: boolean,
	preferredWidthPx: number,
): SidebarLayoutSnapshot {
	const baseWidth = clampNumber(preferredWidthPx, SIDEBAR_MIN_WIDTH_PX, SIDEBAR_MAX_WIDTH_PX);
	if (viewportWidthPx < MEDIUM_MIN_WIDTH_PX) {
		return {
			mode: "compact-sheet",
			open: sidebarOpen,
			reservedTrackPx: 0,
			effectiveWidthPx: 0,
			overlayOpen: sidebarOpen,
		};
	}
	if (viewportWidthPx <= SIDEBAR_OVERLAY_MAX_PX) {
		return {
			mode: "overlay",
			open: sidebarOpen,
			reservedTrackPx: 0,
			effectiveWidthPx: baseWidth,
			overlayOpen: sidebarOpen,
		};
	}
	const maxAllowedForMainFloor = Math.max(
		SIDEBAR_MIN_WIDTH_PX,
		viewportWidthPx - MAIN_CONTENT_FLOOR_PX,
	);
	const clampedWidth = clampNumber(
		baseWidth,
		SIDEBAR_MIN_WIDTH_PX,
		Math.min(SIDEBAR_MAX_WIDTH_PX, maxAllowedForMainFloor),
	);
	return {
		mode: "reserved-track",
		open: sidebarOpen,
		reservedTrackPx: sidebarOpen ? clampedWidth : 0,
		effectiveWidthPx: clampedWidth,
		overlayOpen: false,
	};
}

export function evaluateShellLayout(
	facts: HostViewportFacts,
	previous: ShellLayoutSnapshot | null,
	options: { readonly sidebarOpen: boolean; readonly sidebarPreferredWidthPx: number },
): ShellLayoutSnapshot {
	const widthClass = resolveWidthClass(facts.viewportWidthPx);
	const sidebar = resolveSidebarLayout(
		facts.viewportWidthPx,
		options.sidebarOpen,
		options.sidebarPreferredWidthPx,
	);
	const availableWidth = Math.max(0, facts.viewportWidthPx - sidebar.reservedTrackPx);
	const computedMainWidth =
		facts.mainWidthPx > 0 ? Math.min(facts.mainWidthPx, availableWidth) : availableWidth;
	const previousPlacement =
		previous?.inspectorPlacement ?? (widthClass === "compact" ? "sheet-full" : "sheet-side");
	const inspectorPlacement = resolveInspectorPlacement(
		computedMainWidth,
		previousPlacement,
		widthClass,
	);
	const bottomPlacement = resolveBottomPlacement(
		facts.viewportHeightPx,
		facts.keyboardInsetPx,
		widthClass,
	);
	return {
		widthClass,
		inspectorPlacement,
		bottomPlacement,
		sidebar,
		mainAvailableWidthPx: computedMainWidth,
		facts,
	};
}

export interface ShellLayoutPolicyService {
	readonly snapshot: SubscriptionRef.SubscriptionRef<ShellLayoutSnapshot>;
	readonly updateViewport: (facts: HostViewportFacts) => Effect.Effect<ShellLayoutSnapshot>;
	readonly setSidebarOpen: (open: boolean) => Effect.Effect<ShellLayoutSnapshot>;
	readonly setSidebarWidth: (widthPx: number) => Effect.Effect<ShellLayoutSnapshot>;
}

export class ShellLayoutPolicy extends Context.Service<
	ShellLayoutPolicy,
	ShellLayoutPolicyService
>()("@hudson/ui-logic/ShellLayoutPolicy") {}

export function createShellLayoutPolicy(initial?: {
	readonly facts?: HostViewportFacts;
	readonly sidebarOpen?: boolean;
	readonly sidebarPreferredWidthPx?: number;
}): Effect.Effect<ShellLayoutPolicyService> {
	return Effect.gen(function* () {
		const initialFacts = initial?.facts ?? defaultViewportFacts();
		const prefsRef = yield* Ref.make({
			sidebarOpen: initial?.sidebarOpen ?? true,
			sidebarPreferredWidthPx: initial?.sidebarPreferredWidthPx ?? SIDEBAR_DEFAULT_WIDTH_PX,
		});
		const initialSnap = evaluateShellLayout(initialFacts, null, yield* Ref.get(prefsRef));
		const snapshot = yield* SubscriptionRef.make(initialSnap);

		const recompute = (
			nextFacts?: HostViewportFacts,
			patch?: { readonly sidebarOpen?: boolean; readonly sidebarPreferredWidthPx?: number },
		): Effect.Effect<ShellLayoutSnapshot> =>
			Effect.gen(function* () {
				const prefs = yield* Ref.updateAndGet(prefsRef, (cur) => ({
					sidebarOpen: patch?.sidebarOpen ?? cur.sidebarOpen,
					sidebarPreferredWidthPx:
						patch?.sidebarPreferredWidthPx !== undefined
							? clampNumber(
									patch.sidebarPreferredWidthPx,
									SIDEBAR_MIN_WIDTH_PX,
									SIDEBAR_MAX_WIDTH_PX,
								)
							: cur.sidebarPreferredWidthPx,
				}));
				return yield* SubscriptionRef.updateAndGet(snapshot, (prev) =>
					evaluateShellLayout(nextFacts ?? prev.facts, prev, prefs),
				);
			});

		return {
			snapshot,
			updateViewport: (facts) => recompute(facts),
			setSidebarOpen: (open) => recompute(undefined, { sidebarOpen: open }),
			setSidebarWidth: (widthPx) => recompute(undefined, { sidebarPreferredWidthPx: widthPx }),
		};
	});
}

interface SplitPanelConfig {
	readonly region: PanelRegion;
	readonly groupId: string;
	readonly primaryId: string;
	readonly minPx: number;
	readonly primaryFloorPx: number;
	readonly maxRatio: number;
	readonly stepPx: number;
}

const SPLIT_PANEL_CONFIGS: Readonly<Record<PanelRegion, SplitPanelConfig>> = {
	inspector: {
		region: "inspector",
		groupId: "hudson-main",
		primaryId: "centre",
		minPx: INSPECTOR_MIN_PX,
		primaryFloorPx: INSPECTOR_PRIMARY_FLOOR_PX,
		maxRatio: SPLIT_MAX_SECONDARY_RATIO,
		stepPx: SPLIT_STEP_PX,
	},
	bottom: {
		region: "bottom",
		groupId: "hudson-centre",
		primaryId: "content",
		minPx: BOTTOM_MIN_PX,
		primaryFloorPx: BOTTOM_PRIMARY_FLOOR_PX,
		maxRatio: SPLIT_MAX_SECONDARY_RATIO,
		stepPx: SPLIT_STEP_PX,
	},
};

interface SplitPanelBounds {
	readonly available: boolean;
	readonly capacityPx: number;
	readonly minPx: number;
	readonly maxPx: number;
}

interface SplitPanelState {
	readonly region: PanelRegion;
	readonly committedPreferredPx: number;
	readonly actualPx: number;
	readonly collapsed: boolean;
	readonly transientClamp: boolean;
	readonly secondaryPercent: number;
	readonly primaryPercent: number;
}

type SplitKeyboardKey =
	| "ArrowLeft"
	| "ArrowRight"
	| "ArrowUp"
	| "ArrowDown"
	| "Home"
	| "End"
	| "Enter";

export function computeSplitCapacity(containerSizePx: number, handleSizePx: number): number {
	const safeContainer = Number.isFinite(containerSizePx) ? Math.max(0, containerSizePx) : 0;
	const safeHandle = Number.isFinite(handleSizePx) ? Math.max(0, handleSizePx) : 0;
	return Math.max(0, safeContainer - safeHandle);
}

export function computeSplitBounds(region: PanelRegion, capacityPx: number): SplitPanelBounds {
	const cfg = SPLIT_PANEL_CONFIGS[region];
	const safeCapacity = Number.isFinite(capacityPx) ? Math.max(0, capacityPx) : 0;
	const rawMax = Math.min(safeCapacity * cfg.maxRatio, safeCapacity - cfg.primaryFloorPx);
	if (rawMax < cfg.minPx) {
		return {
			available: false,
			capacityPx: safeCapacity,
			minPx: cfg.minPx,
			maxPx: 0,
		};
	}
	return {
		available: true,
		capacityPx: safeCapacity,
		minPx: cfg.minPx,
		maxPx: Math.floor(rawMax),
	};
}

function splitPercentages(
	actualPx: number,
	capacityPx: number,
): { readonly primaryPercent: number; readonly secondaryPercent: number } {
	if (capacityPx <= 0 || actualPx <= 0) {
		return { primaryPercent: 100, secondaryPercent: 0 };
	}
	const secondaryPercent = clampNumber((actualPx * 100) / capacityPx, 0, 100);
	return {
		primaryPercent: 100 - secondaryPercent,
		secondaryPercent,
	};
}

export function createSplitPanelState(
	region: PanelRegion,
	committedPreferredPx: number,
	capacityPx: number,
	collapsed = false,
): SplitPanelState {
	const cfg = SPLIT_PANEL_CONFIGS[region];
	const normalizedPreferred = Math.max(
		cfg.minPx,
		Number.isFinite(committedPreferredPx) ? Math.round(committedPreferredPx) : cfg.minPx,
	);
	return applySplitViewportResize(
		{
			region,
			committedPreferredPx: normalizedPreferred,
			actualPx: collapsed ? 0 : normalizedPreferred,
			collapsed,
			transientClamp: false,
			secondaryPercent: 0,
			primaryPercent: 100,
		},
		capacityPx,
	);
}

export function applySplitViewportResize(
	state: SplitPanelState,
	capacityPx: number,
): SplitPanelState {
	const bounds = computeSplitBounds(state.region, capacityPx);
	if (!bounds.available) {
		return {
			...state,
			actualPx: 0,
			transientClamp: !state.collapsed,
			primaryPercent: 100,
			secondaryPercent: 0,
		};
	}
	if (state.collapsed) {
		return {
			...state,
			actualPx: 0,
			transientClamp: false,
			primaryPercent: 100,
			secondaryPercent: 0,
		};
	}
	const clamped = clampNumber(state.committedPreferredPx, bounds.minPx, bounds.maxPx);
	const pct = splitPercentages(clamped, bounds.capacityPx);
	return {
		...state,
		actualPx: clamped,
		transientClamp: clamped !== state.committedPreferredPx,
		...pct,
	};
}

export function applySplitUserResize(
	state: SplitPanelState,
	requestedPx: number,
	capacityPx: number,
): { readonly state: SplitPanelState; readonly shouldPersist: boolean } {
	const bounds = computeSplitBounds(state.region, capacityPx);
	if (!bounds.available) {
		return {
			state: applySplitViewportResize(state, capacityPx),
			shouldPersist: false,
		};
	}
	const clamped = Math.round(clampNumber(requestedPx, bounds.minPx, bounds.maxPx));
	const pct = splitPercentages(clamped, bounds.capacityPx);
	return {
		state: {
			...state,
			committedPreferredPx: clamped,
			actualPx: clamped,
			collapsed: false,
			transientClamp: false,
			...pct,
		},
		shouldPersist: clamped >= bounds.minPx,
	};
}

export function applySplitKeyboard(
	state: SplitPanelState,
	key: SplitKeyboardKey,
	capacityPx: number,
	options?: { readonly rtl?: boolean },
): {
	readonly handled: boolean;
	readonly state: SplitPanelState;
	readonly shouldPersist: boolean;
} {
	const bounds = computeSplitBounds(state.region, capacityPx);
	if (!bounds.available) {
		return { handled: false, state, shouldPersist: false };
	}
	const cfg = SPLIT_PANEL_CONFIGS[state.region];
	const current = state.collapsed
		? 0
		: clampNumber(state.actualPx || state.committedPreferredPx, bounds.minPx, bounds.maxPx);

	if (key === "Enter") {
		if (state.collapsed) {
			const restored = clampNumber(state.committedPreferredPx, bounds.minPx, bounds.maxPx);
			const pct = splitPercentages(restored, bounds.capacityPx);
			return {
				handled: true,
				state: {
					...state,
					actualPx: restored,
					collapsed: false,
					transientClamp: restored !== state.committedPreferredPx,
					...pct,
				},
				shouldPersist: false,
			};
		}
		return {
			handled: true,
			state: {
				...state,
				actualPx: 0,
				collapsed: true,
				transientClamp: false,
				primaryPercent: 100,
				secondaryPercent: 0,
			},
			shouldPersist: false,
		};
	}

	if (key === "Home") {
		const res = applySplitUserResize(state, bounds.minPx, capacityPx);
		return { handled: true, ...res };
	}
	if (key === "End") {
		const res = applySplitUserResize(state, bounds.maxPx, capacityPx);
		return { handled: true, ...res };
	}

	if (state.region === "inspector") {
		if (key !== "ArrowLeft" && key !== "ArrowRight") {
			return { handled: false, state, shouldPersist: false };
		}
		const growKey = options?.rtl ? "ArrowRight" : "ArrowLeft";
		const delta = key === growKey ? cfg.stepPx : -cfg.stepPx;
		const res = applySplitUserResize(state, current + delta, capacityPx);
		return { handled: true, ...res };
	}

	if (key !== "ArrowUp" && key !== "ArrowDown") {
		return { handled: false, state, shouldPersist: false };
	}
	const delta = key === "ArrowUp" ? cfg.stepPx : -cfg.stepPx;
	const res = applySplitUserResize(state, current + delta, capacityPx);
	return { handled: true, ...res };
}

export function validatePersistedSplitLayout(
	expectedPanelIds: readonly string[],
	rawJson: string,
): Readonly<Record<string, number>> | null {
	if (expectedPanelIds.length === 0) return null;
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const expectedSet = new Set(expectedPanelIds);
		const entries = Object.entries(parsed);
		if (entries.length !== expectedSet.size) return null;
		let sum = 0;
		const out: Record<string, number> = {};
		for (const [id, val] of entries) {
			if (!expectedSet.has(id) || typeof val !== "number" || !Number.isFinite(val)) return null;
			if (val < 0 || val > 100) return null;
			sum += val;
			out[id] = val;
		}
		return Math.abs(sum - 100) < 0.01 ? out : null;
	} catch {
		return null;
	}
}

interface PanelRouteContext {
	readonly pathname: string;
	readonly threadId?: string;
	readonly panel?: string;
	readonly item?: string;
}

interface PanelSearchParams {
	readonly panel?: string;
	readonly item?: string;
}

interface PanelKindDescriptor {
	readonly id: string;
	readonly title: string;
	readonly region: PanelRegion;
	readonly appliesTo: (route: PanelRouteContext) => boolean;
}

interface PanelRequest {
	readonly kind: string;
	readonly item?: string;
	readonly focus?: boolean;
}

interface PanelTab {
	readonly key: string;
	readonly kind: string;
	readonly item?: string;
	readonly region: PanelRegion;
	readonly source: "owner" | "agent" | "route" | "restore" | "default";
}

interface ClosedPanelEntry {
	readonly tab: PanelTab;
	readonly index: number;
}

interface PanelFocusTarget {
	readonly scopeKey: string;
	readonly tabKey: string;
	readonly version: number;
}

export interface PanelScopeState {
	readonly scopeKey: string;
	readonly threadId?: string;
	readonly tabs: readonly PanelTab[];
	readonly visible: Readonly<Partial<Record<PanelRegion, string>>>;
	readonly last: Readonly<Partial<Record<PanelRegion, string>>>;
	readonly presentation: Readonly<Partial<Record<PanelRegion, PanelPresentation>>>;
	readonly closed: readonly ClosedPanelEntry[];
	readonly parkedViewerKeys: readonly string[];
	readonly ownerChosen: boolean;
	readonly agentOpened: boolean;
	readonly currentRegion: PanelRegion;
	readonly pendingRequest: PanelRequest | null;
	readonly pendingSource: "owner" | "agent" | "route" | "restore" | "default" | null;
	readonly pendingRoute: PanelRouteContext | null;
	readonly focusTarget: PanelFocusTarget | null;
}

interface PanelTabViewState {
	readonly scopeKey: string;
	readonly tab: PanelTab;
	readonly visible: boolean;
	readonly active: boolean;
	readonly parked: boolean;
	readonly presentation: PanelPresentation | null;
}

function panelScopeKey(route: Pick<PanelRouteContext, "pathname" | "threadId">): string {
	return route.threadId ? `thread/${route.threadId}` : `route/${route.pathname}`;
}

export function panelTabKey(kind: string, item?: string): string {
	return JSON.stringify([kind, item ?? null]);
}

function panelScopedTabAtomKey(scopeKey: string, tabKey: string): string {
	return `${scopeKey}\0${tabKey}`;
}

function emptyPanelScopeState(scopeKey: string, threadId?: string): PanelScopeState {
	return {
		scopeKey,
		...(threadId !== undefined ? { threadId } : {}),
		tabs: [],
		visible: {},
		last: {},
		presentation: {},
		closed: [],
		parkedViewerKeys: [],
		ownerChosen: false,
		agentOpened: false,
		currentRegion: "inspector",
		pendingRequest: null,
		pendingSource: null,
		pendingRoute: null,
		focusTarget: null,
	};
}

const panelScopeAtomCoreFamily = Atom.family((scopeKey: string) =>
	Atom.make<PanelScopeState>(emptyPanelScopeState(scopeKey)),
);

const panelTabAtomCoreFamily = Atom.family((_scopedTabKey: string) =>
	Atom.make<PanelTabViewState | null>(null),
);

export const PanelTabAtomFamily = UiAtom.family(panelTabAtomCoreFamily, {
	name: "hudson/panelTab",
});

function deriveTabViewState(scope: PanelScopeState, tabKey: string): PanelTabViewState | null {
	const tab = scope.tabs.find((t) => t.key === tabKey);
	if (!tab) return null;
	const visible = scope.visible[tab.region] === tab.key;
	return {
		scopeKey: scope.scopeKey,
		tab,
		visible,
		active: visible && scope.currentRegion === tab.region,
		parked: scope.parkedViewerKeys.includes(tab.key),
		presentation: scope.presentation[tab.region] ?? null,
	};
}

function tabViewStatesEqual(a: PanelTabViewState | null, b: PanelTabViewState | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.scopeKey === b.scopeKey &&
		a.tab.key === b.tab.key &&
		a.tab.kind === b.tab.kind &&
		a.tab.item === b.tab.item &&
		a.tab.region === b.tab.region &&
		a.tab.source === b.tab.source &&
		a.visible === b.visible &&
		a.active === b.active &&
		a.parked === b.parked &&
		a.presentation === b.presentation
	);
}

export interface PanelDockStoreService {
	readonly atomRegistry: AtomRegistry.AtomRegistry;
	readonly registerKind: (kind: PanelKindDescriptor) => Effect.Effect<void>;
	readonly listKinds: () => Effect.Effect<readonly PanelKindDescriptor[]>;
	readonly getScope: (scopeKey: string) => Effect.Effect<PanelScopeState>;
	readonly bindRoute: (
		route: PanelRouteContext,
		writeSearch: (search: PanelSearchParams) => void,
	) => Effect.Effect<void>;
	readonly openOwner: (
		scopeKey: string,
		request: PanelRequest,
		route?: PanelRouteContext,
	) => Effect.Effect<boolean>;
	readonly openProactive: (
		scopeKey: string,
		request: PanelRequest,
		route?: PanelRouteContext,
	) => Effect.Effect<boolean>;
	readonly selectTab: (
		scopeKey: string,
		region: PanelRegion,
		tabKey: string,
		focus?: boolean,
	) => Effect.Effect<boolean>;
	readonly setPresentation: (
		scopeKey: string,
		region: PanelRegion,
		presentation: PanelPresentation,
	) => Effect.Effect<PanelScopeState>;
	readonly hideRegion: (scopeKey: string, region: PanelRegion) => Effect.Effect<PanelScopeState>;
	readonly showRegion: (
		scopeKey: string,
		region: PanelRegion,
		defaultKind?: string,
	) => Effect.Effect<boolean>;
	readonly closeTab: (scopeKey: string, region?: PanelRegion) => Effect.Effect<PanelScopeState>;
	readonly reopenClosedTab: (scopeKey: string) => Effect.Effect<boolean>;
	readonly cycleTab: (scopeKey: string, delta: 1 | -1) => Effect.Effect<boolean>;
	readonly toggleMaximise: (
		scopeKey: string,
		region?: PanelRegion,
	) => Effect.Effect<PanelScopeState>;
	readonly getScopeAtom: (scopeKey: string) => Atom.Writable<PanelScopeState, PanelScopeState>;
	readonly getTabAtom: (
		scopeKey: string,
		tabKey: string,
	) => Atom.Writable<PanelTabViewState | null, PanelTabViewState | null>;
}

export class PanelDockStore extends Context.Service<PanelDockStore, PanelDockStoreService>()(
	"@hudson/ui-logic/PanelDockStore",
) {}

export function createPanelDockStore(options?: {
	readonly maxClosedUndo?: number;
	readonly maxParkedViewers?: number;
	readonly atomRegistry?: AtomRegistry.AtomRegistry;
	readonly onScopeChange?: (scope: PanelScopeState) => void;
}): Effect.Effect<PanelDockStoreService> {
	return Effect.gen(function* () {
		const maxClosedUndo = options?.maxClosedUndo ?? PANEL_CLOSED_UNDO_CAP;
		const maxParkedViewers = options?.maxParkedViewers ?? PANEL_DEFAULT_PARKED_CAP;
		const atomRegistry = options?.atomRegistry ?? AtomRegistry.make();

		const kindsRef = yield* Ref.make<ReadonlyMap<string, PanelKindDescriptor>>(new Map());
		const scopes = new Map<string, PanelScopeState>();
		const scopeRoutes = new Map<string, PanelRouteContext>();
		const routeRef = yield* Ref.make<PanelRouteContext>({ pathname: "/" });
		const routeKeyRef = yield* Ref.make<string | null>(null);
		const writeSearchRef = yield* Ref.make<((search: PanelSearchParams) => void) | null>(null);
		const suppressedSearchesRef = yield* Ref.make<ReadonlySet<string>>(new Set());
		const focusVersionRef = yield* Ref.make(0);

		const getOrCreateScope = (
			scopeKey: string,
			threadId?: string,
		): Effect.Effect<PanelScopeState> =>
			Effect.sync(() => {
				const existing = scopes.get(scopeKey);
				if (existing) return existing;
				const created = emptyPanelScopeState(scopeKey, threadId);
				scopes.set(scopeKey, created);
				return created;
			});

		const commitScope = (nextScope: PanelScopeState): Effect.Effect<PanelScopeState> =>
			Effect.sync(() => {
				const prevScope = scopes.get(nextScope.scopeKey);
				scopes.set(nextScope.scopeKey, nextScope);
				atomRegistry.set(panelScopeAtomCoreFamily(nextScope.scopeKey), nextScope);

				const affectedTabKeys = new Set<string>();
				if (prevScope) {
					for (const tab of prevScope.tabs) affectedTabKeys.add(tab.key);
				}
				for (const tab of nextScope.tabs) affectedTabKeys.add(tab.key);
				for (const tabKey of affectedTabKeys) {
					const prevView = prevScope ? deriveTabViewState(prevScope, tabKey) : null;
					const nextView = deriveTabViewState(nextScope, tabKey);
					if (!tabViewStatesEqual(prevView, nextView)) {
						atomRegistry.set(
							panelTabAtomCoreFamily(panelScopedTabAtomKey(nextScope.scopeKey, tabKey)),
							nextView,
						);
					}
				}

				options?.onScopeChange?.(nextScope);
				return nextScope;
			});

		const currentTabOf = (scope: PanelScopeState): PanelTab | undefined => {
			const key =
				scope.visible[scope.currentRegion] ?? scope.visible.inspector ?? scope.visible.bottom;
			return key ? scope.tabs.find((t) => t.key === key) : undefined;
		};

		const emitRouteSearch = (scope: PanelScopeState, suppress: boolean): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (suppress) return;
				const writer = yield* Ref.get(writeSearchRef);
				if (!writer) return;
				const route = yield* Ref.get(routeRef);
				if (panelScopeKey(route) !== scope.scopeKey) return;
				const tab = currentTabOf(scope);
				const nextSearch: PanelSearchParams = tab
					? { panel: tab.kind, ...(tab.item !== undefined ? { item: tab.item } : {}) }
					: {};
				if (route.panel === nextSearch.panel && route.item === nextSearch.item) return;
				const sig = JSON.stringify([
					route.pathname,
					route.threadId ?? null,
					nextSearch.panel ?? null,
					nextSearch.item ?? null,
				]);
				yield* Ref.update(suppressedSearchesRef, (set) => {
					const next = new Set(set);
					next.add(sig);
					return next;
				});
				writer(nextSearch);
			});

		const addParkedViewer = (existing: readonly string[], tabKey: string): readonly string[] => {
			const deduped = existing.filter((k) => k !== tabKey);
			const appended = [...deduped, tabKey];
			return appended.length > maxParkedViewers
				? appended.slice(appended.length - maxParkedViewers)
				: appended;
		};

		const openInScope = (
			scopeKey: string,
			request: PanelRequest,
			source: "owner" | "agent" | "route" | "restore" | "default",
			routeOverride?: PanelRouteContext,
		): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				const activeRoute = yield* Ref.get(routeRef);
				const route = routeOverride ?? scopeRoutes.get(scopeKey) ?? activeRoute;
				if (routeOverride) {
					scopeRoutes.set(scopeKey, routeOverride);
				}
				const kinds = yield* Ref.get(kindsRef);
				const scope = yield* getOrCreateScope(scopeKey, route.threadId);
				if (source === "agent" && scope.ownerChosen) {
					return false;
				}
				const descriptor = kinds.get(request.kind);
				if (!descriptor) {
					yield* commitScope({
						...scope,
						pendingRequest: request,
						pendingSource: source,
						pendingRoute: route,
					});
					return false;
				}
				if (!descriptor.appliesTo(route)) {
					return false;
				}
				const key = panelTabKey(request.kind, request.item);
				const existingTab = scope.tabs.find((t) => t.key === key);
				const nextTabs = [...scope.tabs];
				let nextClosed = [...scope.closed];
				let tab: PanelTab;
				if (existingTab) {
					tab = existingTab;
				} else {
					tab = {
						key,
						kind: request.kind,
						...(request.item !== undefined ? { item: request.item } : {}),
						region: descriptor.region,
						source,
					};
					const closedIdx = nextClosed.findIndex((entry) => entry.tab.key === key);
					const closedEntry = closedIdx >= 0 ? nextClosed[closedIdx] : undefined;
					if (closedIdx >= 0) {
						nextClosed = nextClosed.filter((entry) => entry.tab.key !== key);
					}
					const insertAt =
						closedEntry !== undefined
							? clampNumber(closedEntry.index, 0, nextTabs.length)
							: nextTabs.length;
					nextTabs.splice(insertAt, 0, tab);
				}

				const shouldFocus = request.focus ?? source === "owner";
				const nextFocusVersion = shouldFocus
					? yield* Ref.updateAndGet(focusVersionRef, (v) => v + 1)
					: yield* Ref.get(focusVersionRef);

				const prevVisibleKey = scope.visible[tab.region];
				let nextParked = scope.parkedViewerKeys.filter((k) => k !== tab.key);
				if (prevVisibleKey && prevVisibleKey !== tab.key) {
					nextParked = [...addParkedViewer(nextParked, prevVisibleKey)];
				}

				const nextScope: PanelScopeState = {
					...scope,
					tabs: nextTabs,
					closed: nextClosed,
					visible: { ...scope.visible, [tab.region]: tab.key },
					last: { ...scope.last, [tab.region]: tab.key },
					presentation: {
						...scope.presentation,
						[tab.region]: scope.presentation[tab.region] === "maximised" ? "maximised" : "dock",
					},
					parkedViewerKeys: nextParked,
					ownerChosen: scope.ownerChosen || source === "owner" || source === "route",
					agentOpened: source === "agent" ? true : scope.agentOpened,
					currentRegion: tab.region,
					pendingRequest: null,
					pendingSource: null,
					pendingRoute: null,
					focusTarget: shouldFocus
						? { scopeKey, tabKey: tab.key, version: nextFocusVersion }
						: scope.focusTarget,
				};
				yield* commitScope(nextScope);
				yield* emitRouteSearch(nextScope, source === "default" || source === "route");
				return true;
			});

		const service: PanelDockStoreService = {
			atomRegistry,
			registerKind: (kind) =>
				Effect.gen(function* () {
					yield* Ref.update(kindsRef, (map) => {
						const next = new Map(map);
						next.set(kind.id, kind);
						return next;
					});
					const allScopes = Array.from(scopes.values());
					for (const scope of allScopes) {
						if (scope.pendingRequest && scope.pendingRequest.kind === kind.id) {
							yield* openInScope(
								scope.scopeKey,
								scope.pendingRequest,
								scope.pendingSource ?? "restore",
								scope.pendingRoute ?? scopeRoutes.get(scope.scopeKey),
							);
						}
					}
				}),
			listKinds: () => Ref.get(kindsRef).pipe(Effect.map((m) => Array.from(m.values()))),
			getScope: (scopeKey) => getOrCreateScope(scopeKey),
			bindRoute: (nextRoute, writeSearch) =>
				Effect.gen(function* () {
					yield* Ref.set(writeSearchRef, writeSearch);
					const scopeKey = panelScopeKey(nextRoute);
					scopeRoutes.set(scopeKey, nextRoute);
					const nextSig = JSON.stringify([
						nextRoute.pathname,
						nextRoute.threadId ?? null,
						nextRoute.panel ?? null,
						nextRoute.item ?? null,
					]);
					const prevSig = yield* Ref.get(routeKeyRef);
					if (prevSig === nextSig) return;
					yield* Ref.set(routeRef, nextRoute);
					yield* Ref.set(routeKeyRef, nextSig);
					const wasProgrammatic = yield* Ref.modify(suppressedSearchesRef, (set) => {
						if (!set.has(nextSig)) return [false, new Set<string>()] as const;
						const next = new Set(set);
						next.delete(nextSig);
						return [true, next] as const;
					});
					if (wasProgrammatic) return;
					if (nextRoute.panel) {
						yield* openInScope(
							scopeKey,
							{
								kind: nextRoute.panel,
								...(nextRoute.item !== undefined ? { item: nextRoute.item } : {}),
								focus: false,
							},
							"route",
							nextRoute,
						);
					}
				}),
			openOwner: (scopeKey, request, route) => openInScope(scopeKey, request, "owner", route),
			openProactive: (scopeKey, request, route) => openInScope(scopeKey, request, "agent", route),
			selectTab: (scopeKey, region, tabKey, focus = false) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const tab = scope.tabs.find((t) => t.region === region && t.key === tabKey);
					if (!tab) return false;
					return yield* openInScope(
						scopeKey,
						{
							kind: tab.kind,
							...(tab.item !== undefined ? { item: tab.item } : {}),
							focus,
						},
						"owner",
					);
				}),
			setPresentation: (scopeKey, region, presentation) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const activeKey = scope.visible[region];
					let nextParked = scope.parkedViewerKeys;
					if (presentation === "park" && activeKey) {
						nextParked = addParkedViewer(nextParked, activeKey);
					} else if (presentation !== "park" && activeKey) {
						nextParked = nextParked.filter((k) => k !== activeKey);
					}
					const nextScope: PanelScopeState = {
						...scope,
						presentation: { ...scope.presentation, [region]: presentation },
						parkedViewerKeys: nextParked,
					};
					return yield* commitScope(nextScope);
				}),
			hideRegion: (scopeKey, region) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const visibleKey = scope.visible[region];
					if (!visibleKey) return scope;
					const nextVisible: Partial<Record<PanelRegion, string>> = { ...scope.visible };
					delete nextVisible[region];
					const other: PanelRegion = region === "inspector" ? "bottom" : "inspector";
					const nextScope: PanelScopeState = {
						...scope,
						visible: nextVisible,
						presentation: { ...scope.presentation, [region]: "park" },
						parkedViewerKeys: addParkedViewer(scope.parkedViewerKeys, visibleKey),
						currentRegion: nextVisible[other] ? other : scope.currentRegion,
						ownerChosen: true,
					};
					yield* commitScope(nextScope);
					yield* emitRouteSearch(nextScope, false);
					return nextScope;
				}),
			showRegion: (scopeKey, region, defaultKind) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const lastKey = scope.last[region];
					const candidate =
						scope.tabs.find((t) => t.key === lastKey) ??
						[...scope.tabs].reverse().find((t) => t.region === region);
					if (candidate) {
						return yield* openInScope(
							scopeKey,
							{
								kind: candidate.kind,
								...(candidate.item !== undefined ? { item: candidate.item } : {}),
								focus: true,
							},
							"owner",
						);
					}
					if (defaultKind) {
						return yield* openInScope(scopeKey, { kind: defaultKind, focus: true }, "owner");
					}
					return false;
				}),
			closeTab: (scopeKey, region) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const targetRegion = region ?? scope.currentRegion;
					const activeKey = scope.visible[targetRegion];
					if (!activeKey) return scope;
					const index = scope.tabs.findIndex((t) => t.key === activeKey);
					if (index < 0) return scope;
					const tab = scope.tabs[index];
					if (!tab) return scope;
					const nextTabs = [...scope.tabs.slice(0, index), ...scope.tabs.slice(index + 1)];
					const closedStack = [...scope.closed, { tab, index }];
					const cappedClosed =
						closedStack.length > maxClosedUndo
							? closedStack.slice(closedStack.length - maxClosedUndo)
							: closedStack;
					const after =
						nextTabs.slice(index).find((t) => t.region === targetRegion) ??
						[...nextTabs.slice(0, index)].reverse().find((t) => t.region === targetRegion);
					const nextVisible: Partial<Record<PanelRegion, string>> = { ...scope.visible };
					const nextPresentation: Partial<Record<PanelRegion, PanelPresentation>> = {
						...scope.presentation,
					};
					let nextFocusTarget = scope.focusTarget;
					if (after) {
						nextVisible[targetRegion] = after.key;
						const version = yield* Ref.updateAndGet(focusVersionRef, (v) => v + 1);
						nextFocusTarget = { scopeKey, tabKey: after.key, version };
					} else {
						delete nextVisible[targetRegion];
						delete nextPresentation[targetRegion];
					}
					const other: PanelRegion = targetRegion === "bottom" ? "inspector" : "bottom";
					const nextScope: PanelScopeState = {
						...scope,
						tabs: nextTabs,
						closed: cappedClosed,
						visible: nextVisible,
						last: after ? { ...scope.last, [targetRegion]: after.key } : scope.last,
						presentation: nextPresentation,
						parkedViewerKeys: scope.parkedViewerKeys.filter((k) => k !== tab.key),
						currentRegion: after ? targetRegion : nextVisible[other] ? other : targetRegion,
						ownerChosen: true,
						focusTarget: nextFocusTarget,
					};
					yield* commitScope(nextScope);
					yield* emitRouteSearch(nextScope, false);
					return nextScope;
				}),
			reopenClosedTab: (scopeKey) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const entry = scope.closed[scope.closed.length - 1];
					if (!entry) return false;
					return yield* openInScope(
						scopeKey,
						{
							kind: entry.tab.kind,
							...(entry.tab.item !== undefined ? { item: entry.tab.item } : {}),
							focus: true,
						},
						"owner",
					);
				}),
			cycleTab: (scopeKey, delta) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const regionTabs = scope.tabs.filter((t) => t.region === scope.currentRegion);
					if (regionTabs.length === 0) return false;
					const activeKey = scope.visible[scope.currentRegion];
					const idx = regionTabs.findIndex((t) => t.key === activeKey);
					if (idx < 0) return false;
					const nextTab = regionTabs[(idx + delta + regionTabs.length) % regionTabs.length];
					if (!nextTab) return false;
					return yield* openInScope(
						scopeKey,
						{
							kind: nextTab.kind,
							...(nextTab.item !== undefined ? { item: nextTab.item } : {}),
							focus: true,
						},
						"owner",
					);
				}),
			toggleMaximise: (scopeKey, region) =>
				Effect.gen(function* () {
					const scope = yield* getOrCreateScope(scopeKey);
					const targetRegion = region ?? scope.currentRegion;
					if (!scope.visible[targetRegion]) return scope;
					const currentPres = scope.presentation[targetRegion] ?? "dock";
					const nextPres: PanelPresentation = currentPres === "maximised" ? "dock" : "maximised";
					const nextScope: PanelScopeState = {
						...scope,
						presentation: { ...scope.presentation, [targetRegion]: nextPres },
						currentRegion: targetRegion,
					};
					return yield* commitScope(nextScope);
				}),
			getScopeAtom: (scopeKey) => panelScopeAtomCoreFamily(scopeKey),
			getTabAtom: (scopeKey, tabKey) =>
				panelTabAtomCoreFamily(panelScopedTabAtomKey(scopeKey, tabKey)),
		};

		return service;
	});
}

type OverlayKind =
	| "menu"
	| "popover"
	| "dialog"
	| "alert-dialog"
	| "sheet"
	| "settings-modal"
	| "compact-panel";

interface OverlayEntry {
	readonly id: string;
	readonly kind: OverlayKind;
	readonly triggerId: string | null;
	readonly modal: boolean;
	readonly dismissOnEscape: boolean;
	readonly dismissOnOutsidePress: boolean;
	readonly order: number;
}

type OverlayDismissReason = "escape" | "outside-press" | "back" | "programmatic";

interface OverlayDismissResult {
	readonly dismissed: OverlayEntry | null;
	readonly focusTargetId: string;
	readonly consumed: boolean;
}

function resolveOverlayFocusReturn(
	entry: Pick<OverlayEntry, "triggerId">,
	isAvailable: (elementId: string) => boolean,
): string {
	if (entry.triggerId && isAvailable(entry.triggerId)) {
		return entry.triggerId;
	}
	return "main";
}

export interface OverlayStackPolicyService {
	readonly entries: SubscriptionRef.SubscriptionRef<readonly OverlayEntry[]>;
	readonly push: (entry: Omit<OverlayEntry, "order">) => Effect.Effect<OverlayEntry>;
	readonly remove: (id: string) => Effect.Effect<OverlayEntry | null>;
	readonly top: () => Effect.Effect<OverlayEntry | null>;
	readonly dismissTopmost: (
		reason: OverlayDismissReason,
		isTriggerAvailable?: (elementId: string) => boolean,
	) => Effect.Effect<OverlayDismissResult>;
}

export class OverlayStackPolicy extends Context.Service<
	OverlayStackPolicy,
	OverlayStackPolicyService
>()("@hudson/ui-logic/OverlayStackPolicy") {}

function sortOverlayStack(entries: readonly OverlayEntry[]): readonly OverlayEntry[] {
	return [...entries].sort((a, b) => a.order - b.order);
}

export function createOverlayStackPolicy(): Effect.Effect<OverlayStackPolicyService> {
	return Effect.gen(function* () {
		const entries = yield* SubscriptionRef.make<readonly OverlayEntry[]>([]);
		const seqRef = yield* Ref.make(0);

		return {
			entries,
			push: (entry) =>
				Effect.gen(function* () {
					const order = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
					const full: OverlayEntry = { ...entry, order };
					yield* SubscriptionRef.update(entries, (list) =>
						sortOverlayStack([...list.filter((e) => e.id !== entry.id), full]),
					);
					return full;
				}),
			remove: (id) =>
				SubscriptionRef.modify(entries, (list) => {
					const found = list.find((e) => e.id === id) ?? null;
					if (!found) return [null, list] as const;
					return [found, list.filter((e) => e.id !== id)] as const;
				}),
			top: () =>
				SubscriptionRef.get(entries).pipe(
					Effect.map((list) => (list.length > 0 ? (list[list.length - 1] ?? null) : null)),
				),
			dismissTopmost: (reason, isTriggerAvailable = () => true) =>
				SubscriptionRef.modify(
					entries,
					(list): readonly [OverlayDismissResult, readonly OverlayEntry[]] => {
						const topmost = list.length > 0 ? list[list.length - 1] : undefined;
						if (!topmost) {
							return [{ dismissed: null, focusTargetId: "main", consumed: false }, list] as const;
						}
						if (reason === "escape" && !topmost.dismissOnEscape) {
							return [{ dismissed: null, focusTargetId: "main", consumed: true }, list] as const;
						}
						if (reason === "outside-press" && !topmost.dismissOnOutsidePress) {
							return [{ dismissed: null, focusTargetId: "main", consumed: true }, list] as const;
						}
						const nextList = list.slice(0, -1);
						const focusTargetId = resolveOverlayFocusReturn(topmost, isTriggerAvailable);
						return [{ dismissed: topmost, focusTargetId, consumed: true }, nextList] as const;
					},
				),
		};
	});
}

type ScrollAnchorMode =
	| "following-bottom"
	| "free-scrolling"
	| "anchored-to-message"
	| "settling-jump";

interface ScrollAnchorState {
	readonly mode: ScrollAnchorMode;
	readonly anchorKey: string | null;
	readonly pixelOffset: number;
	readonly distanceFromBottomPx: number;
	readonly targetKey: string | null;
	readonly peekPx: number;
	readonly automatedWritesHalted: boolean;
	readonly datasetGeneration: number;
}

interface ScrollMetrics {
	readonly scrollTopPx: number;
	readonly scrollHeightPx: number;
	readonly clientHeightPx: number;
	readonly visibleAnchorKey: string | null;
	readonly visibleAnchorOffsetPx: number;
}

interface ScrollCompensationPlan {
	readonly writeScrollTopDeltaPx: number;
	readonly scrollToBottom: boolean;
	readonly suppressedByUserIntent: boolean;
}

export function createScrollAnchorState(datasetGeneration = 1): ScrollAnchorState {
	return {
		mode: "following-bottom",
		anchorKey: null,
		pixelOffset: 0,
		distanceFromBottomPx: 0,
		targetKey: null,
		peekPx: SCROLL_PEEK_PX,
		automatedWritesHalted: false,
		datasetGeneration,
	};
}

function computeDistanceFromBottom(
	metrics: Pick<ScrollMetrics, "scrollTopPx" | "scrollHeightPx" | "clientHeightPx">,
): number {
	return Math.max(0, metrics.scrollHeightPx - metrics.clientHeightPx - metrics.scrollTopPx);
}

export function onUserScroll(state: ScrollAnchorState, metrics: ScrollMetrics): ScrollAnchorState {
	const distance = computeDistanceFromBottom(metrics);
	if (distance <= SCROLL_BOTTOM_THRESHOLD_PX) {
		return {
			...state,
			mode: "following-bottom",
			anchorKey: metrics.visibleAnchorKey,
			pixelOffset: metrics.visibleAnchorOffsetPx,
			distanceFromBottomPx: distance,
			targetKey: null,
			automatedWritesHalted: false,
		};
	}
	return {
		...state,
		mode: "free-scrolling",
		anchorKey: metrics.visibleAnchorKey,
		pixelOffset: metrics.visibleAnchorOffsetPx,
		distanceFromBottomPx: distance,
		targetKey: null,
		automatedWritesHalted: true,
	};
}

export function onUserScrollIntentInterrupt(state: ScrollAnchorState): ScrollAnchorState {
	return {
		...state,
		mode:
			state.mode === "following-bottom"
				? "free-scrolling"
				: state.mode === "settling-jump"
					? "free-scrolling"
					: state.mode,
		targetKey: null,
		automatedWritesHalted: true,
	};
}

export function beginJumpToMessage(
	state: ScrollAnchorState,
	targetKey: string,
	peekPx = SCROLL_PEEK_PX,
): ScrollAnchorState {
	return {
		...state,
		mode: "settling-jump",
		targetKey,
		anchorKey: targetKey,
		pixelOffset: peekPx,
		peekPx,
		automatedWritesHalted: false,
	};
}

export function settleJumpToMessage(
	state: ScrollAnchorState,
	resolvedAnchorKey: string,
	pixelOffset: number,
): ScrollAnchorState {
	if (state.automatedWritesHalted || state.mode !== "settling-jump") {
		return state;
	}
	return {
		...state,
		mode: "anchored-to-message",
		anchorKey: resolvedAnchorKey,
		pixelOffset,
		targetKey: null,
	};
}

export function planReflowCompensation(
	state: ScrollAnchorState,
	anchorOffsetDeltaPx: number,
): ScrollCompensationPlan {
	if (state.automatedWritesHalted || state.mode === "free-scrolling") {
		return {
			writeScrollTopDeltaPx: 0,
			scrollToBottom: false,
			suppressedByUserIntent: state.automatedWritesHalted,
		};
	}
	if (state.mode === "following-bottom") {
		return {
			writeScrollTopDeltaPx: 0,
			scrollToBottom: true,
			suppressedByUserIntent: false,
		};
	}
	return {
		writeScrollTopDeltaPx: anchorOffsetDeltaPx,
		scrollToBottom: false,
		suppressedByUserIntent: false,
	};
}

interface HeightCacheKey {
	readonly datasetGeneration: number;
	readonly rowKey: string;
	readonly rowRevision: number;
	readonly containerWidthBucket: number;
	readonly fontScale: number;
}

function encodeHeightCacheKey(key: HeightCacheKey): string {
	return `${key.datasetGeneration}|${key.rowKey}|${key.rowRevision}|${key.containerWidthBucket}|${key.fontScale}`;
}

export class BoundedHeightCache {
	readonly #maxEntries: number;
	readonly #entries = new Map<string, number>();

	constructor(maxEntries = HEIGHT_CACHE_MAX_ENTRIES) {
		this.#maxEntries = Math.max(1, maxEntries);
	}

	get size(): number {
		return this.#entries.size;
	}

	get(key: HeightCacheKey): number | undefined {
		const encoded = encodeHeightCacheKey(key);
		const value = this.#entries.get(encoded);
		if (value === undefined) return undefined;
		this.#entries.delete(encoded);
		this.#entries.set(encoded, value);
		return value;
	}

	set(key: HeightCacheKey, heightPx: number): void {
		if (!Number.isFinite(heightPx) || heightPx < 0) return;
		const encoded = encodeHeightCacheKey(key);
		if (this.#entries.has(encoded)) {
			this.#entries.delete(encoded);
		}
		this.#entries.set(encoded, heightPx);
		while (this.#entries.size > this.#maxEntries) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
	}

	clearDataset(datasetGeneration: number): void {
		const prefix = `${datasetGeneration}|`;
		for (const key of this.#entries.keys()) {
			if (key.startsWith(prefix)) {
				this.#entries.delete(key);
			}
		}
	}

	clear(): void {
		this.#entries.clear();
	}
}
