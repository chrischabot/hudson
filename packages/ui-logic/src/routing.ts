import * as Route from "@effect/ui/Route";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

const OptionalString = Schema.optional(Schema.String);

const ConversationSearchFields = {
	c: OptionalString,
	e: OptionalString,
	at: OptionalString,
	i: OptionalString,
	panel: OptionalString,
	item: OptionalString,
	from: OptionalString,
} as const;

const HudsonRoute = Route.union({
	Root: Route.make("/"),
	New: Route.make("/new", {
		search: {
			host: OptionalString,
			ws: OptionalString,
			project: OptionalString,
		},
	}),
	Thread: Route.make("/t/:threadId", {
		params: { threadId: Schema.String },
		search: ConversationSearchFields,
	}),
	Projects: Route.make("/projects", {
		search: { create: OptionalString },
	}),
	Project: Route.make("/p/:projectId", {
		params: { projectId: Schema.String },
		search: ConversationSearchFields,
	}),
	ProjectTab: Route.make("/p/:projectId/:tab", {
		params: { projectId: Schema.String, tab: Schema.String },
		search: ConversationSearchFields,
	}),
	ProjectStaff: Route.make("/p/:projectId/staff/:staffId", {
		params: { projectId: Schema.String, staffId: Schema.String },
		search: ConversationSearchFields,
	}),
	StaffThread: Route.make("/p/:projectId/staff/:staffId/t/:threadId", {
		params: { projectId: Schema.String, staffId: Schema.String, threadId: Schema.String },
		search: ConversationSearchFields,
	}),
	Chief: Route.make("/chief", {
		search: {
			title: OptionalString,
			text: OptionalString,
			url: OptionalString,
			...ConversationSearchFields,
		},
	}),
	NeedsYou: Route.make("/needs-you", {
		search: {
			item: OptionalString,
			tab: OptionalString,
			review: OptionalString,
			revision: OptionalString,
			mode: OptionalString,
			focus: OptionalString,
		},
	}),
	Today: Route.make("/today"),
	Prs: Route.make("/prs"),
	Archive: Route.make("/archive"),
	Chats: Route.make("/chats"),
	Hosts: Route.make("/hosts"),
	HostDetail: Route.make("/hosts/:hostId", {
		params: { hostId: Schema.String },
		search: { tab: OptionalString },
	}),
	Spaces: Route.make("/spaces"),
	SpaceBoard: Route.make("/spaces/:slug", {
		params: { slug: Schema.String },
	}),
	Pair: Route.make("/pair"),
	Welcome: Route.make("/welcome"),
	Settings: Route.make("/settings"),
	SettingsAccount: Route.make("/settings/account"),
	SettingsAdvanced: Route.make("/settings/advanced"),
	SettingsAppearance: Route.make("/settings/appearance"),
	SettingsBrowser: Route.make("/settings/browser"),
	SettingsChannels: Route.make("/settings/channels"),
	SettingsGeneral: Route.make("/settings/general"),
	SettingsKeyboard: Route.make("/settings/keyboard"),
	SettingsModels: Route.make("/settings/models"),
	SettingsNotifications: Route.make("/settings/notifications"),
	SettingsPayments: Route.make("/settings/payments"),
	SettingsPrivacy: Route.make("/settings/privacy"),
	SettingsPreauthorisations: Route.make("/settings/preauthorisations", {
		search: {
			thread: OptionalString,
			rule: OptionalString,
		},
	}),
	SettingsProjects: Route.make("/settings/projects"),
	SettingsStorage: Route.make("/settings/storage"),
	SettingsTools: Route.make("/settings/tools"),
	SettingsUsage: Route.make("/settings/usage", {
		search: { tab: OptionalString },
	}),
	Error: Route.make("/error", {
		search: {
			code: OptionalString,
			message: OptionalString,
		},
	}),
	NotFound: Route.make("/*"),
});

type HudsonRouteValue = Schema.Schema.Type<typeof HudsonRoute>;

export const SETTINGS_CHILD_ROUTES = [
	"account",
	"advanced",
	"appearance",
	"browser",
	"channels",
	"general",
	"keyboard",
	"models",
	"notifications",
	"payments",
	"preauthorisations",
	"privacy",
	"projects",
	"storage",
	"tools",
	"usage",
] as const;

interface ValidatedConversationSearch {
	readonly c?: string;
	readonly e?: number;
	readonly i?: string;
	readonly panel?: string;
	readonly item?: string;
}

type ConversationJumpTarget =
	| { readonly kind: "interaction"; readonly interactionId: string }
	| { readonly kind: "entry"; readonly entryIndex: number }
	| null;

export interface ParsedHudsonUrl {
	readonly href: string;
	readonly pathname: string;
	readonly search: string;
	readonly hash: string;
	readonly route: HudsonRouteValue;
	readonly rawSearch: Readonly<Record<string, string>>;
	readonly conversationSearch: ValidatedConversationSearch;
	readonly jumpTarget: ConversationJumpTarget;
	readonly normalizedHref: string | null;
	readonly notFound: boolean;
}

function isSettingsPath(pathname: string): boolean {
	return pathname === "/settings" || pathname.startsWith("/settings/");
}

function splitUrlParts(href: string): {
	readonly pathname: string;
	readonly search: string;
	readonly hash: string;
} {
	const hashIdx = href.indexOf("#");
	const hash = hashIdx >= 0 ? href.slice(hashIdx) : "";
	const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
	const searchIdx = withoutHash.indexOf("?");
	const rawPath = searchIdx >= 0 ? withoutHash.slice(0, searchIdx) : withoutHash;
	const search = searchIdx >= 0 ? withoutHash.slice(searchIdx) : "";
	const pathname = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
	return { pathname, search, hash };
}

function parseRawSearch(search: string): Readonly<Record<string, string>> {
	const out: Record<string, string> = {};
	const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
	for (const [key, value] of params.entries()) {
		if (!(key in out)) {
			out[key] = value;
		}
	}
	return out;
}

function parseSafeNonNegativeInt(raw: string | undefined): number | undefined {
	if (raw === undefined || !/^\d+$/u.test(raw)) return undefined;
	const num = Number(raw);
	if (!Number.isSafeInteger(num) || num < 0) return undefined;
	return num;
}

function validateConversationSearch(
	rawSearch: Readonly<Record<string, string>>,
): ValidatedConversationSearch {
	const rawC = rawSearch.c;
	const c = rawC !== undefined && rawC.length > 0 && !rawC.includes("/") ? rawC : undefined;
	const e = parseSafeNonNegativeInt(rawSearch.e ?? rawSearch.at);
	const rawI = rawSearch.i;
	const i = rawI !== undefined && rawI.length > 0 ? rawI : undefined;
	const rawPanel = rawSearch.panel;
	const panel = rawPanel !== undefined && rawPanel.length > 0 ? rawPanel : undefined;
	const rawItem = rawSearch.item;
	const item = rawItem !== undefined && rawItem.length > 0 ? rawItem : undefined;
	return {
		...(c !== undefined ? { c } : {}),
		...(e !== undefined ? { e } : {}),
		...(i !== undefined ? { i } : {}),
		...(panel !== undefined ? { panel } : {}),
		...(item !== undefined ? { item } : {}),
	};
}

function resolveConversationJumpTarget(
	search: ValidatedConversationSearch,
): ConversationJumpTarget {
	if (search.i !== undefined) {
		return { kind: "interaction", interactionId: search.i };
	}
	if (search.e !== undefined) {
		return { kind: "entry", entryIndex: search.e };
	}
	return null;
}

const SENSITIVE_QUERY_KEY_EXACT =
	/^(?:text|title|url|body|share|prompt|draft|q|query|token|code|secret|password|passwd|pwd|auth|session|cookie|key|apikey|api_key|access_token|refresh_token|id_token|client_secret|bearer|credential|signature|sig)$/iu;

const SENSITIVE_QUERY_KEY_SUBSTRING =
	/(?:token|secret|password|credential|auth|cookie|apikey|api_key|session)/iu;

function isSensitiveReturnQueryKey(key: string): boolean {
	const normalized = key.trim().toLowerCase();
	return (
		SENSITIVE_QUERY_KEY_EXACT.test(normalized) || SENSITIVE_QUERY_KEY_SUBSTRING.test(normalized)
	);
}

function decodeQueryKey(rawKey: string): string {
	try {
		return decodeURIComponent(rawKey.replaceAll("+", " "));
	} catch {
		return rawKey;
	}
}

function rawQuerySegments(search: string): readonly string[] {
	const stripped = search.startsWith("?") ? search.slice(1) : search;
	if (stripped.length === 0) return [];
	return stripped.split("&").filter((seg) => seg.length > 0);
}

function segmentKey(segment: string): string {
	const eqIdx = segment.indexOf("=");
	const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
	return decodeQueryKey(rawKey);
}

function formatHrefWithRawSegments(
	pathname: string,
	segments: readonly string[],
	hash: string,
): string {
	const qs = segments.join("&");
	return `${pathname}${qs.length > 0 ? `?${qs}` : ""}${hash}`;
}

function stripPanelFromHref(href: string): string {
	const parts = splitUrlParts(href);
	const kept = rawQuerySegments(parts.search).filter((seg) => {
		const key = segmentKey(seg);
		return key !== "panel" && key !== "item";
	});
	return formatHrefWithRawSegments(parts.pathname, kept, parts.hash);
}

function withPanelOnHref(href: string, panel: string, item?: string): string {
	const parts = splitUrlParts(href);
	const kept = rawQuerySegments(parts.search).filter((seg) => {
		const key = segmentKey(seg);
		return key !== "panel" && key !== "item";
	});
	const nextSegments = [
		...kept,
		`panel=${encodeURIComponent(panel)}`,
		...(item !== undefined && item.length > 0 ? [`item=${encodeURIComponent(item)}`] : []),
	];
	return formatHrefWithRawSegments(parts.pathname, nextSegments, parts.hash);
}

export function sanitizePanelReturnHref(href: string): string {
	const parts = splitUrlParts(stripPanelFromHref(href));
	const kept = rawQuerySegments(parts.search).filter(
		(seg) => !isSensitiveReturnQueryKey(segmentKey(seg)),
	);
	return formatHrefWithRawSegments(parts.pathname, kept, parts.hash);
}

export function parseHudsonUrl(href: string): ParsedHudsonUrl {
	const parts = splitUrlParts(href);
	const rawSearch = parseRawSearch(parts.search);
	const conversationSearch = validateConversationSearch(rawSearch);
	const jumpTarget = resolveConversationJumpTarget(conversationSearch);
	const resolvedOpt = HudsonRoute.resolve(`${parts.pathname}${parts.search}`);
	const resolved = Option.isSome(resolvedOpt)
		? resolvedOpt.value
		: {
				route: HudsonRoute.NotFound({ params: { "*": parts.pathname.slice(1) } }),
				notFound: true,
				redirected: false,
				invalid: [],
			};

	let normalizedHref: string | null = null;
	if (
		resolved.route._tag === "ProjectTab" &&
		resolved.route.params.tab === "events" &&
		rawSearch.panel === undefined
	) {
		normalizedHref = withPanelOnHref(
			`/p/${encodeURIComponent(resolved.route.params.projectId)}${parts.search}${parts.hash}`,
			"project",
			"events",
		);
	}

	return {
		href: `${parts.pathname}${parts.search}${parts.hash}`,
		pathname: parts.pathname,
		search: parts.search,
		hash: parts.hash,
		route: resolved.route,
		rawSearch,
		conversationSearch,
		jumpTarget,
		normalizedHref,
		notFound: resolved.notFound,
	};
}

export const resolveRootLanding = (enrolled: boolean): string =>
	enrolled ? "/needs-you" : "/pair";

const HudsonHistoryStateSchema = Schema.Struct({
	entryKey: Schema.String,
	index: Schema.Int,
	anchorKey: Schema.optionalKey(Schema.String),
	pixelOffset: Schema.optionalKey(Schema.Number),
	selectedPanel: Schema.optionalKey(Schema.String),
	activeTab: Schema.optionalKey(Schema.String),
	hudsonPanelReturn: Schema.optionalKey(Schema.String),
});

export type HudsonHistoryState = Schema.Schema.Type<typeof HudsonHistoryStateSchema>;

interface HudsonHistoryStatePatch {
	readonly anchorKey?: string | undefined;
	readonly pixelOffset?: number | undefined;
	readonly selectedPanel?: string | undefined;
	readonly activeTab?: string | undefined;
	readonly hudsonPanelReturn?: string | undefined;
}

export function sanitizeHistoryState(
	entryKey: string,
	index: number,
	input?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch,
): HudsonHistoryState {
	// invariant(BP05-2.3/B1): history.state stores only compact navigation metadata, never message bodies, drafts, or secrets
	const raw = (input ?? {}) as Readonly<Record<string, unknown>>;
	const anchorKey = typeof raw.anchorKey === "string" ? raw.anchorKey : undefined;
	const pixelOffset =
		typeof raw.pixelOffset === "number" && Number.isFinite(raw.pixelOffset)
			? raw.pixelOffset
			: undefined;
	const selectedPanel = typeof raw.selectedPanel === "string" ? raw.selectedPanel : undefined;
	const activeTab = typeof raw.activeTab === "string" ? raw.activeTab : undefined;
	const hudsonPanelReturn =
		typeof raw.hudsonPanelReturn === "string"
			? sanitizePanelReturnHref(raw.hudsonPanelReturn)
			: undefined;
	return {
		entryKey,
		index,
		...(anchorKey !== undefined ? { anchorKey } : {}),
		...(pixelOffset !== undefined ? { pixelOffset } : {}),
		...(selectedPanel !== undefined ? { selectedPanel } : {}),
		...(activeTab !== undefined ? { activeTab } : {}),
		...(hudsonPanelReturn !== undefined ? { hudsonPanelReturn } : {}),
	};
}

interface HistoryEntry {
	readonly href: string;
	readonly parsed: ParsedHudsonUrl;
	readonly state: HudsonHistoryState;
}

export interface HostHistorySnapshot {
	readonly entries: readonly HistoryEntry[];
	readonly index: number;
	readonly current: HistoryEntry;
	readonly background: HistoryEntry;
	readonly settingsOpen: boolean;
	readonly settingsVisitStartIndex: number | null;
	readonly settingsTriggerId: string | null;
	readonly compactPanelOpen: boolean;
}

export interface SettingsCloseOutcome {
	readonly closed: boolean;
	readonly action: "go" | "replace" | "noop";
	readonly delta: number;
	readonly focusTargetId: string;
	readonly snapshot: HostHistorySnapshot;
}

interface PanelCloseOutcome {
	readonly closed: boolean;
	readonly action: "back" | "replace" | "noop";
	readonly snapshot: HostHistorySnapshot;
}

export interface HostHistoryAdapterService {
	readonly snapshot: SubscriptionRef.SubscriptionRef<HostHistorySnapshot>;
	readonly push: (
		href: string,
		options?: {
			readonly state?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch;
			readonly triggerId?: string | null;
		},
	) => Effect.Effect<HostHistorySnapshot>;
	readonly replace: (
		href: string,
		options?: {
			readonly state?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch;
		},
	) => Effect.Effect<HostHistorySnapshot>;
	readonly go: (delta: number) => Effect.Effect<HostHistorySnapshot>;
	readonly back: () => Effect.Effect<HostHistorySnapshot>;
	readonly forward: () => Effect.Effect<HostHistorySnapshot>;
	readonly openSettings: (
		href: string,
		triggerId?: string | null,
	) => Effect.Effect<HostHistorySnapshot>;
	readonly closeSettings: (
		isTriggerMounted?: (id: string) => boolean,
	) => Effect.Effect<SettingsCloseOutcome>;
	readonly openCompactPanel: (
		panel: string,
		item?: string,
	) => Effect.Effect<{ readonly pushed: boolean; readonly snapshot: HostHistorySnapshot }>;
	readonly closeCompactPanel: () => Effect.Effect<PanelCloseOutcome>;
	readonly updateScrollState: (
		anchorKey: string | undefined,
		pixelOffset: number | undefined,
	) => Effect.Effect<HostHistorySnapshot>;
}

export class HostHistoryAdapter extends Context.Service<
	HostHistoryAdapter,
	HostHistoryAdapterService
>()("@hudson/ui-logic/HostHistoryAdapter") {}

function makeEntry(
	href: string,
	entryKey: string,
	index: number,
	state?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch,
): HistoryEntry {
	const parsed = parseHudsonUrl(href);
	return {
		href: parsed.href,
		parsed,
		state: sanitizeHistoryState(entryKey, index, state),
	};
}

interface SettingsVisitSnapshot {
	readonly background: HistoryEntry;
	readonly visitStartIndex: number | null;
	readonly triggerId: string | null;
}

export function createHostHistoryAdapter(options?: {
	readonly initialHref?: string;
	readonly desktopSettingsModal?: boolean;
}): Effect.Effect<HostHistoryAdapterService> {
	return Effect.gen(function* () {
		const desktopModal = options?.desktopSettingsModal ?? true;
		const keyCounterRef = yield* Ref.make(1);
		const nextEntryKey = Ref.updateAndGet(keyCounterRef, (n) => n + 1).pipe(
			Effect.map((n) => `h-${n}`),
		);

		const initialHref = options?.initialHref ?? "/";
		const initialEntry = makeEntry(initialHref, "h-1", 0);
		const fallbackRootEntry = makeEntry("/", "h-root-fallback", -1);
		const initialIsSettings = desktopModal && isSettingsPath(initialEntry.parsed.pathname);
		const settingsVisits = new Map<string, SettingsVisitSnapshot>();
		if (initialIsSettings) {
			settingsVisits.set(initialEntry.state.entryKey, {
				background: fallbackRootEntry,
				visitStartIndex: null,
				triggerId: null,
			});
		}

		const initialSnapshot: HostHistorySnapshot = {
			entries: [initialEntry],
			index: 0,
			current: initialEntry,
			background: initialIsSettings ? fallbackRootEntry : initialEntry,
			settingsOpen: initialIsSettings,
			settingsVisitStartIndex: null,
			settingsTriggerId: null,
			compactPanelOpen: initialEntry.parsed.conversationSearch.panel !== undefined,
		};

		const snapshot = yield* SubscriptionRef.make(initialSnapshot);

		const deriveFromNavigation = (
			prev: HostHistorySnapshot,
			nextEntries: readonly HistoryEntry[],
			nextIndex: number,
			triggerId?: string | null,
			mode: "push" | "replace" | "traverse" = "traverse",
		): HostHistorySnapshot => {
			const current = nextEntries[nextIndex] ?? prev.current;
			const enteringSettings = desktopModal && isSettingsPath(current.parsed.pathname);
			if (enteringSettings) {
				if (mode === "traverse") {
					const saved = settingsVisits.get(current.state.entryKey);
					if (saved) {
						const liveBackground =
							saved.visitStartIndex !== null &&
							saved.visitStartIndex >= 0 &&
							saved.visitStartIndex < nextIndex &&
							nextEntries[saved.visitStartIndex]?.state.entryKey === saved.background.state.entryKey
								? (nextEntries[saved.visitStartIndex] ?? saved.background)
								: saved.background;
						const validStartIndex =
							saved.visitStartIndex !== null &&
							saved.visitStartIndex >= 0 &&
							saved.visitStartIndex < nextIndex &&
							nextEntries[saved.visitStartIndex]?.state.entryKey === saved.background.state.entryKey
								? saved.visitStartIndex
								: null;
						return {
							entries: nextEntries,
							index: nextIndex,
							current,
							background: liveBackground,
							settingsOpen: true,
							settingsVisitStartIndex: validStartIndex,
							settingsTriggerId: saved.triggerId,
							compactPanelOpen: liveBackground.parsed.conversationSearch.panel !== undefined,
						};
					}
				}

				if (!prev.settingsOpen) {
					const startedFromWorkspace =
						nextIndex > prev.background.state.index && prev.background.state.index >= 0;
					const visitStartIndex = startedFromWorkspace ? prev.background.state.index : null;
					const resolvedTrigger = triggerId ?? prev.settingsTriggerId;
					settingsVisits.set(current.state.entryKey, {
						background: prev.background,
						visitStartIndex,
						triggerId: resolvedTrigger,
					});
					return {
						entries: nextEntries,
						index: nextIndex,
						current,
						background: prev.background,
						settingsOpen: true,
						settingsVisitStartIndex: visitStartIndex,
						settingsTriggerId: resolvedTrigger,
						compactPanelOpen: prev.background.parsed.conversationSearch.panel !== undefined,
					};
				}

				settingsVisits.set(current.state.entryKey, {
					background: prev.background,
					visitStartIndex: prev.settingsVisitStartIndex,
					triggerId: prev.settingsTriggerId,
				});
				return {
					entries: nextEntries,
					index: nextIndex,
					current,
					background: prev.background,
					settingsOpen: true,
					settingsVisitStartIndex: prev.settingsVisitStartIndex,
					settingsTriggerId: prev.settingsTriggerId,
					compactPanelOpen: prev.background.parsed.conversationSearch.panel !== undefined,
				};
			}
			return {
				entries: nextEntries,
				index: nextIndex,
				current,
				background: current,
				settingsOpen: false,
				settingsVisitStartIndex: null,
				settingsTriggerId: null,
				compactPanelOpen: current.parsed.conversationSearch.panel !== undefined,
			};
		};

		const pushImpl = (
			href: string,
			opts?: {
				readonly state?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch;
				readonly triggerId?: string | null;
			},
		): Effect.Effect<HostHistorySnapshot> =>
			Effect.gen(function* () {
				const entryKey = yield* nextEntryKey;
				return yield* SubscriptionRef.updateAndGet(snapshot, (prev) => {
					const nextIndex = prev.index + 1;
					const entry = makeEntry(href, entryKey, nextIndex, opts?.state);
					const nextEntries = [...prev.entries.slice(0, prev.index + 1), entry];
					return deriveFromNavigation(prev, nextEntries, nextIndex, opts?.triggerId, "push");
				});
			});

		const replaceImpl = (
			href: string,
			opts?: {
				readonly state?: Readonly<Record<string, unknown>> | HudsonHistoryStatePatch;
			},
		): Effect.Effect<HostHistorySnapshot> =>
			Effect.gen(function* () {
				const entryKey = yield* nextEntryKey;
				return yield* SubscriptionRef.updateAndGet(snapshot, (prev) => {
					const entry = makeEntry(href, entryKey, prev.index, opts?.state);
					const nextEntries = [
						...prev.entries.slice(0, prev.index),
						entry,
						...prev.entries.slice(prev.index + 1),
					];
					return deriveFromNavigation(prev, nextEntries, prev.index, undefined, "replace");
				});
			});

		const goImpl = (delta: number): Effect.Effect<HostHistorySnapshot> =>
			SubscriptionRef.updateAndGet(snapshot, (prev) => {
				if (delta === 0) return prev;
				const target = Math.max(0, Math.min(prev.entries.length - 1, prev.index + delta));
				if (target === prev.index) return prev;
				return deriveFromNavigation(prev, prev.entries, target, undefined, "traverse");
			});

		return {
			snapshot,
			push: pushImpl,
			replace: replaceImpl,
			go: goImpl,
			back: () => goImpl(-1),
			forward: () => goImpl(1),
			openSettings: (href, triggerId) =>
				pushImpl(isSettingsPath(splitUrlParts(href).pathname) ? href : "/settings", {
					...(triggerId !== undefined ? { triggerId } : {}),
				}),
			closeSettings: (isTriggerMounted = () => true) =>
				Effect.gen(function* () {
					const prev = yield* SubscriptionRef.get(snapshot);
					if (!prev.settingsOpen || !isSettingsPath(prev.current.parsed.pathname)) {
						return {
							closed: false,
							action: "noop",
							delta: 0,
							focusTargetId: "main",
							snapshot: prev,
						};
					}
					const focusTargetId =
						prev.settingsTriggerId && isTriggerMounted(prev.settingsTriggerId)
							? prev.settingsTriggerId
							: "main";
					const visitDepth =
						prev.settingsVisitStartIndex !== null ? prev.index - prev.settingsVisitStartIndex : 0;
					if (prev.settingsVisitStartIndex !== null && visitDepth > 0) {
						const next = yield* goImpl(-visitDepth);
						return {
							closed: true,
							action: "go",
							delta: -visitDepth,
							focusTargetId,
							snapshot: next,
						};
					}
					const next = yield* replaceImpl(prev.background.href, {
						state: prev.background.state,
					});
					return {
						closed: true,
						action: "replace",
						delta: 0,
						focusTargetId,
						snapshot: next,
					};
				}),
			openCompactPanel: (panel, item) =>
				Effect.gen(function* () {
					const prev = yield* SubscriptionRef.get(snapshot);
					const parts = splitUrlParts(prev.current.href);
					const existingParams = parseRawSearch(parts.search);
					const opening = existingParams.panel === undefined;
					const nextHref = withPanelOnHref(prev.current.href, panel, item);
					const sanitizedReturn = sanitizePanelReturnHref(prev.current.href);
					const preservedReturn = opening ? sanitizedReturn : prev.current.state.hudsonPanelReturn;
					const nextState: HudsonHistoryStatePatch = {
						...prev.current.state,
						selectedPanel: panel,
						...(item !== undefined ? { activeTab: item } : {}),
						...(preservedReturn !== undefined ? { hudsonPanelReturn: preservedReturn } : {}),
					};
					const next = opening
						? yield* pushImpl(nextHref, { state: nextState })
						: yield* replaceImpl(nextHref, { state: nextState });
					return { pushed: opening, snapshot: next };
				}),
			closeCompactPanel: () =>
				Effect.gen(function* () {
					const prev = yield* SubscriptionRef.get(snapshot);
					const parts = splitUrlParts(prev.current.href);
					const existingParams = parseRawSearch(parts.search);
					if (existingParams.panel === undefined) {
						return { closed: false, action: "noop", snapshot: prev };
					}
					const bare = stripPanelFromHref(prev.current.href);
					const sanitizedBare = sanitizePanelReturnHref(bare);
					const storedReturn = prev.current.state.hudsonPanelReturn;
					const prevEntry = prev.index > 0 ? prev.entries[prev.index - 1] : undefined;
					if (
						storedReturn === sanitizedBare &&
						prevEntry !== undefined &&
						prevEntry.href === bare
					) {
						const next = yield* goImpl(-1);
						return { closed: true, action: "back", snapshot: next };
					}
					const next = yield* replaceImpl(bare, {
						state: {
							anchorKey: prev.current.state.anchorKey,
							pixelOffset: prev.current.state.pixelOffset,
						},
					});
					return { closed: true, action: "replace", snapshot: next };
				}),
			updateScrollState: (anchorKey, pixelOffset) =>
				SubscriptionRef.updateAndGet(snapshot, (prev) => {
					const updatedState = sanitizeHistoryState(prev.current.state.entryKey, prev.index, {
						...prev.current.state,
						...(anchorKey !== undefined ? { anchorKey } : {}),
						...(pixelOffset !== undefined ? { pixelOffset } : {}),
					});
					const updatedEntry: HistoryEntry = {
						...prev.current,
						state: updatedState,
					};
					const nextEntries = [
						...prev.entries.slice(0, prev.index),
						updatedEntry,
						...prev.entries.slice(prev.index + 1),
					];
					return {
						...prev,
						entries: nextEntries,
						current: updatedEntry,
						background: prev.settingsOpen ? prev.background : updatedEntry,
					};
				}),
		};
	});
}
