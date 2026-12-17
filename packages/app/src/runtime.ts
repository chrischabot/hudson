import * as Html from "@effect/ui/html/Html";
import * as UiAtom from "@effect/ui/UiAtom";
import {
	type AccountScopeKey,
	buildRowsWindowed,
	type ChiefAccountStoreService,
	ClientPersistence,
	type ClientPersistenceService,
	ComposerService,
	type ComposerServiceApi,
	ConversationTranscript,
	computeDraftConflictSignature,
	createChiefAccountStore,
	createComposerService,
	createDepartureJournal,
	createDevicePrefsService,
	createDirectoryService,
	createDurableOutbox,
	createHostQueries,
	createIndexedDbClientPersistence,
	createNotificationRouter,
	createProjectStore,
	createThreadLeaseManager,
	createVolatileClientPersistence,
	type DepartureJournalService,
	type DepartureStagingPort,
	type DevicePrefsApi,
	DevicePrefsService,
	DirectoryService,
	type DirectoryServiceApi,
	DurableOutbox,
	type DurableOutboxService,
	type FetchCharterFn,
	HostQueries,
	type HostQueriesService,
	type HostQueryCallFn,
	HUDSON_USER_IDB_NAME,
	type MissingHistoryHole,
	NotificationRouter,
	type NotificationRouterService,
	type NotificationSink,
	type ProjectStoreService,
	QueryError,
	type StoredDraftRecord,
	ThreadLeaseManager,
	type ThreadLeaseManagerService,
	type ThreadLeasePolicy,
	type TranscriptEntry,
	TwoSidedDepIndex,
	type UploadResult,
	type UploadTransportPort,
	uploadAttachment,
} from "@hudson/client";
import {
	type IncrementalMarkdownSnapshot,
	MarkdownView,
	resolveCachedMarkdownSnapshot,
} from "@hudson/elements";
import {
	type AudioDictationPlatform,
	type BrowserPlatformOptions,
	type ClipboardPlatform,
	type FilePlatform,
	makeBrowserPlatformLayer,
	NotificationPlatform,
	PlatformCapabilities,
	type PlatformLayerServices,
	type SystemLinksPlatform,
	type ViewportPlatform,
	type WebServiceWorkerPlatform,
} from "@hudson/platform";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { TranscriptRow } from "@hudson/shared/conversation";
import { mintUuidv7 } from "@hudson/shared/identity";
import {
	CommandPaletteEngine,
	type CommandPaletteEngineService,
	CommandRegistry,
	CommandRegistryService,
	createCommandPaletteEngine,
	createDurableReceiptCoordinator,
	createEffectPresentationSession,
	createHostHistoryAdapter,
	createOverlayStackPolicy,
	createPanelDockStore,
	createSettingsProbeCoordinator,
	createShellLayoutPolicy,
	DurableReceiptCoordinator,
	type DurableReceiptCoordinatorService,
	EffectPresentationSession,
	type EffectPresentationSessionService,
	type ForegroundContextToken,
	HostHistoryAdapter,
	type HostHistoryAdapterService,
	type HostHistorySnapshot,
	type HostViewportFacts,
	type HudsonHistoryState,
	type KeyPlatform,
	OverlayStackPolicy,
	type OverlayStackPolicyService,
	type PaletteAsyncSource,
	type PaletteItem,
	PanelDockStore,
	type PanelDockStoreService,
	SettingsProbeCoordinator,
	type SettingsProbeCoordinatorService,
	ShellLayoutPolicy,
	type ShellLayoutPolicyService,
	sanitizeHistoryState,
	sanitizePanelReturnHref,
} from "@hudson/ui-logic";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

interface ClientBootGateState {
	readonly ssrMode: boolean;
	readonly isClientHydrated: boolean;
	readonly bootEpoch: number;
}

export interface ClientBootGateService {
	readonly state: SubscriptionRef.SubscriptionRef<ClientBootGateState>;
	readonly current: () => Effect.Effect<ClientBootGateState>;
	readonly isHydrated: () => Effect.Effect<boolean>;
	readonly isSsr: () => Effect.Effect<boolean>;
	readonly markClientHydrated: () => Effect.Effect<ClientBootGateState>;
	readonly resetToSsr: () => Effect.Effect<ClientBootGateState>;
}

class ClientBootGate extends Context.Service<ClientBootGate, ClientBootGateService>()(
	"@hudson/app/ClientBootGate",
) {}

const clientBootGateAtom = Atom.make<ClientBootGateState>({
	ssrMode: true,
	isClientHydrated: false,
	bootEpoch: 0,
}).pipe(Atom.keepAlive);

function createClientBootGate(options?: {
	readonly ssrMode?: boolean;
	readonly atomRegistry?: AtomRegistry.AtomRegistry;
}): Effect.Effect<ClientBootGateService> {
	return Effect.gen(function* () {
		const ssrMode = options?.ssrMode ?? false;
		const initial: ClientBootGateState = {
			ssrMode,
			isClientHydrated: !ssrMode,
			bootEpoch: ssrMode ? 0 : 1,
		};
		const state = yield* SubscriptionRef.make<ClientBootGateState>(initial);
		if (options?.atomRegistry !== undefined) {
			options.atomRegistry.set(clientBootGateAtom, initial);
		}

		const writeState = (next: ClientBootGateState): Effect.Effect<ClientBootGateState> =>
			Effect.gen(function* () {
				yield* SubscriptionRef.set(state, next);
				if (options?.atomRegistry !== undefined) {
					options.atomRegistry.set(clientBootGateAtom, next);
				}
				return next;
			});

		return {
			state,
			current: () => SubscriptionRef.get(state),
			isHydrated: () => SubscriptionRef.get(state).pipe(Effect.map((s) => s.isClientHydrated)),
			isSsr: () => SubscriptionRef.get(state).pipe(Effect.map((s) => s.ssrMode)),
			markClientHydrated: () =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					if (cur.isClientHydrated && !cur.ssrMode) return cur;
					return yield* writeState({
						ssrMode: false,
						isClientHydrated: true,
						bootEpoch: cur.bootEpoch + 1,
					});
				}),
			resetToSsr: () =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					return yield* writeState({
						ssrMode: true,
						isClientHydrated: false,
						bootEpoch: cur.bootEpoch + 1,
					});
				}),
		};
	});
}

const ClientBootGateLive = (options?: {
	readonly ssrMode?: boolean;
	readonly atomRegistry?: AtomRegistry.AtomRegistry;
}) => Layer.effect(ClientBootGate, createClientBootGate(options));

interface B1LeakageFinding {
	readonly location: "ssr_html" | "history_state";
	readonly secret: string;
	readonly path?: string;
}

export interface B1LeakageAuditResult {
	readonly clean: boolean;
	readonly findings: readonly B1LeakageFinding[];
}

function collectStringsRecursive(
	value: unknown,
	path: string,
	out: Array<{ readonly path: string; readonly text: string }>,
	visited: Set<unknown>,
): void {
	if (typeof value === "string") {
		out.push({ path, text: value });
		return;
	}
	if (value === null || typeof value !== "object") {
		return;
	}
	if (visited.has(value)) {
		return;
	}
	visited.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			collectStringsRecursive(value[i], `${path}[${i}]`, out, visited);
		}
		return;
	}
	for (const [key, entry] of Object.entries(value as Readonly<Record<string, unknown>>)) {
		collectStringsRecursive(entry, path.length > 0 ? `${path}.${key}` : key, out, visited);
	}
}

export function auditSsrAndHistoryLeakage(
	html: string,
	historyState: unknown,
	plantedSecrets: readonly string[],
): B1LeakageAuditResult {
	// invariant(BP05-2.3/B1): planted row bodies, drafts, share payloads, and secrets must never appear in SSR HTML or history.state
	const findings: B1LeakageFinding[] = [];
	const historyStrings: Array<{ readonly path: string; readonly text: string }> = [];
	collectStringsRecursive(historyState, "history.state", historyStrings, new Set());

	for (const secret of plantedSecrets) {
		if (secret.length === 0) continue;
		const encodedSecret = encodeURIComponent(secret);
		if (html.includes(secret) || (encodedSecret !== secret && html.includes(encodedSecret))) {
			findings.push({ location: "ssr_html", secret });
		}
		for (const item of historyStrings) {
			if (
				item.text.includes(secret) ||
				(encodedSecret !== secret && item.text.includes(encodedSecret))
			) {
				findings.push({ location: "history_state", secret, path: item.path });
				break;
			}
		}
	}

	return {
		clean: findings.length === 0,
		findings,
	};
}

const SENSITIVE_HISTORY_QUERY_EXACT =
	/^(?:text|title|url|body|share|prompt|draft|q|query|token|code|secret|password|passwd|pwd|auth|session|cookie|key|apikey|api_key|access_token|refresh_token|id_token|client_secret|bearer|credential|signature|sig)$/iu;

const SENSITIVE_HISTORY_QUERY_SUBSTRING =
	/(?:token|secret|password|credential|auth|cookie|apikey|api_key|session)/iu;

function isSensitiveHistoryQueryKey(key: string): boolean {
	const normalized = key.trim().toLowerCase();
	return (
		SENSITIVE_HISTORY_QUERY_EXACT.test(normalized) ||
		SENSITIVE_HISTORY_QUERY_SUBSTRING.test(normalized)
	);
}

function stripSensitiveQueryParams(href: string): string {
	const cleaned = sanitizePanelReturnHref(href);
	const hashIdx = cleaned.indexOf("#");
	const hash = hashIdx >= 0 ? cleaned.slice(hashIdx) : "";
	const withoutHash = hashIdx >= 0 ? cleaned.slice(0, hashIdx) : cleaned;
	const qIdx = withoutHash.indexOf("?");
	if (qIdx < 0) return cleaned;
	const pathname = withoutHash.slice(0, qIdx);
	const rawQuery = withoutHash.slice(qIdx + 1);
	if (rawQuery.length === 0) return `${pathname}${hash}`;
	const kept = rawQuery
		.split("&")
		.filter((seg) => seg.length > 0)
		.filter((seg) => {
			const eqIdx = seg.indexOf("=");
			const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
			let decodedKey = rawKey;
			try {
				decodedKey = decodeURIComponent(rawKey.replaceAll("+", " "));
			} catch {}
			return !isSensitiveHistoryQueryKey(decodedKey);
		});
	return `${pathname}${kept.length > 0 ? `?${kept.join("&")}` : ""}${hash}`;
}

export function sanitizeHistoryEntryStateForB1(state: HudsonHistoryState): HudsonHistoryState {
	const sanitized = sanitizeHistoryState(state.entryKey, state.index, state);
	return sanitized.hudsonPanelReturn !== undefined
		? {
				...sanitized,
				hudsonPanelReturn: stripSensitiveQueryParams(sanitized.hudsonPanelReturn),
			}
		: sanitized;
}

export function sanitizeHistorySnapshotForB1(
	snapshot: HostHistorySnapshot,
): Readonly<Record<string, unknown>> {
	return {
		index: snapshot.index,
		settingsOpen: snapshot.settingsOpen,
		compactPanelOpen: snapshot.compactPanelOpen,
		current: {
			pathname: snapshot.current.parsed.pathname,
			state: sanitizeHistoryEntryStateForB1(snapshot.current.state),
		},
		background: {
			pathname: snapshot.background.parsed.pathname,
			state: sanitizeHistoryEntryStateForB1(snapshot.background.state),
		},
		entries: snapshot.entries.map((entry) => ({
			pathname: entry.parsed.pathname,
			state: sanitizeHistoryEntryStateForB1(entry.state),
		})),
	};
}

const TranscriptWindowPayloadSchema = Schema.Struct({
	accountId: Schema.String,
	hostId: Schema.String,
	threadId: Schema.String,
	conversationId: Schema.String,
	historyGeneration: Schema.Int,
	rowKeys: Schema.Array(Schema.String),
	revision: Schema.Int,
	hasEarlier: Schema.Boolean,
	hasLater: Schema.Boolean,
});

type TranscriptWindowPayload = Schema.Schema.Type<typeof TranscriptWindowPayloadSchema>;

const DEFAULT_TRANSCRIPT_WINDOW_SIZE = 100;

export type AppPersistenceMode = "auto" | "indexeddb" | "volatile";

function hasBrowserIndexedDb(): boolean {
	return (
		typeof globalThis.indexedDB === "object" &&
		globalThis.indexedDB !== null &&
		typeof globalThis.indexedDB.open === "function"
	);
}

export function resolveDefaultClientPersistence(options?: {
	readonly ssrMode?: boolean;
	readonly persistenceMode?: AppPersistenceMode;
	readonly indexedDbName?: string;
	readonly indexedDB?: IDBFactory;
}): Effect.Effect<ClientPersistenceService, never, Scope.Scope> {
	const mode = options?.persistenceMode ?? "auto";
	const ssrMode = options?.ssrMode ?? false;
	const useIndexedDb =
		!ssrMode && mode !== "volatile" && (options?.indexedDB !== undefined || hasBrowserIndexedDb());
	if (!useIndexedDb) {
		return createVolatileClientPersistence();
	}
	return createIndexedDbClientPersistence({
		dbName: options?.indexedDbName ?? HUDSON_USER_IDB_NAME,
		...(options?.indexedDB !== undefined ? { indexedDB: options.indexedDB } : {}),
	}).pipe(Effect.catch(() => createVolatileClientPersistence()));
}

type TranscriptWindowLoader = (range: {
	readonly startEntryId: number;
	readonly endEntryId: number;
}) => Effect.Effect<readonly TranscriptEntry[]>;

export interface LiveThreadProjectionSnapshot {
	readonly accountId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly conversationId: string;
	readonly historyGeneration: number;
	readonly revision: number;
	readonly dependencyRevision: number;
	readonly rows: readonly TranscriptRow[];
	readonly rowKeys: readonly string[];
	readonly impactedKeys: readonly string[];
	readonly hasEarlier: boolean;
	readonly hasLater: boolean;
	readonly windowStartEntryId: number;
	readonly windowEndEntryId: number;
	readonly residentEntryCount: number;
	readonly residentPayloadBytes: number;
}

export interface LiveThreadProjection {
	readonly threadId: string;
	readonly conversationId: string;
	readonly windowSize: number;
	readonly transcript: ConversationTranscript;
	readonly depIndex: TwoSidedDepIndex;
	readonly snapshot: SubscriptionRef.SubscriptionRef<LiveThreadProjectionSnapshot>;
	readonly changes: Stream.Stream<LiveThreadProjectionSnapshot>;
	readonly windowChanges: Stream.Stream<TranscriptWindowPayload>;
	readonly current: () => Effect.Effect<LiveThreadProjectionSnapshot>;
	readonly getSnapshotSync: () => LiveThreadProjectionSnapshot;
	readonly residentEntryCount: () => number;
	readonly residentPayloadBytes: () => number;
	readonly subscribe: (listener: (snapshot: LiveThreadProjectionSnapshot) => void) => () => void;
	readonly ingest: (entries: readonly TranscriptEntry[]) => Effect.Effect<{
		readonly impactedKeys: readonly string[];
		readonly snapshot: LiveThreadProjectionSnapshot;
	}>;
	readonly setWindow: (
		startEntryId: number | null,
		endEntryId: number | null,
	) => Effect.Effect<LiveThreadProjectionSnapshot>;
	readonly rewindTo: (headEntryId: number) => Effect.Effect<LiveThreadProjectionSnapshot>;
}

export function reconcileTranscriptRows(
	prevRows: readonly TranscriptRow[],
	nextRows: readonly TranscriptRow[],
): {
	readonly rows: readonly TranscriptRow[];
	readonly changedKeys: readonly string[];
} {
	const prevByKey = new Map<string, TranscriptRow>();
	for (const row of prevRows) {
		prevByKey.set(row.key, row);
	}
	const changedKeys: string[] = [];
	const rows = nextRows.map((nextRow) => {
		const prevRow = prevByKey.get(nextRow.key);
		if (prevRow !== undefined && canonicalJson(prevRow) === canonicalJson(nextRow)) {
			return prevRow;
		}
		changedKeys.push(nextRow.key);
		return nextRow;
	});
	return { rows, changedKeys };
}

function createLiveThreadProjectionCore(config: {
	readonly accountId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly conversationId: string;
	readonly initialGeneration: number;
	readonly windowSize: number;
	readonly windowStartEntryId: number | null;
	readonly windowEndEntryId: number | null;
	readonly loadEntries: TranscriptWindowLoader | undefined;
	readonly maxDepIndexKeys: number | undefined;
	readonly lastVisitedAt: number | undefined;
	readonly holes: readonly MissingHistoryHole[] | undefined;
}): Effect.Effect<LiveThreadProjection> {
	return Effect.gen(function* () {
		const {
			accountId,
			hostId,
			threadId,
			conversationId,
			initialGeneration,
			windowSize,
			loadEntries,
			lastVisitedAt,
		} = config;
		const utf8Encoder = new TextEncoder();
		let activeHoles: MissingHistoryHole[] = config.holes
			? config.holes.map((hole) => ({ ...hole }))
			: [];
		let transcript = new ConversationTranscript(conversationId, initialGeneration);
		for (const hole of activeHoles) {
			transcript.markHole(hole.afterEntryId, hole.beforeEntryId, hole.offline ?? true);
		}
		const depIndex = new TwoSidedDepIndex({
			conversationId,
			historyGeneration: initialGeneration,
			...(config.maxDepIndexKeys !== undefined ? { maxResidentKeys: config.maxDepIndexKeys } : {}),
		});
		if (activeHoles.length > 0) {
			depIndex.setHoles(activeHoles);
		}
		let windowStart: number | null = config.windowStartEntryId;
		let windowEnd: number | null = config.windowEndEntryId;
		let knownFirstEntryId: number | null = null;
		let knownLastEntryId: number | null = null;
		let residentPayloadBytes = 0;
		let revision = 0;

		const updateKnownBounds = (entries: readonly TranscriptEntry[]) => {
			for (const entry of entries) {
				if (knownFirstEntryId === null || entry.entryId < knownFirstEntryId) {
					knownFirstEntryId = entry.entryId;
				}
				if (knownLastEntryId === null || entry.entryId > knownLastEntryId) {
					knownLastEntryId = entry.entryId;
				}
			}
		};

		const selectBoundedEntries = (
			candidates: readonly TranscriptEntry[],
		): {
			readonly entries: readonly TranscriptEntry[];
			readonly startId: number;
			readonly endId: number;
		} => {
			const byId = new Map<number, TranscriptEntry>();
			for (const entry of candidates) {
				byId.set(entry.entryId, entry);
			}
			const sorted = Array.from(byId.values()).sort((a, b) => a.entryId - b.entryId);
			const hasExplicitWindow = windowStart !== null || windowEnd !== null;
			const requestedStart = windowStart ?? knownFirstEntryId ?? sorted[0]?.entryId ?? 0;
			const requestedEnd = windowEnd ?? knownLastEntryId ?? sorted[sorted.length - 1]?.entryId ?? 0;

			let filtered = hasExplicitWindow
				? sorted.filter((entry) => entry.entryId >= requestedStart && entry.entryId <= requestedEnd)
				: sorted;

			if (filtered.length > windowSize) {
				filtered = filtered.slice(filtered.length - windowSize);
			}

			const effectiveStart = hasExplicitWindow
				? filtered.length === windowSize &&
					filtered[0] !== undefined &&
					filtered[0].entryId > requestedStart
					? filtered[0].entryId
					: requestedStart
				: (filtered[0]?.entryId ?? knownFirstEntryId ?? 0);
			const effectiveEnd = hasExplicitWindow
				? requestedEnd
				: (filtered[filtered.length - 1]?.entryId ?? knownLastEntryId ?? 0);

			return {
				entries: filtered,
				startId: effectiveStart,
				endId: effectiveEnd,
			};
		};

		const replaceResidentTranscript = (entries: readonly TranscriptEntry[]) => {
			// invariant(BP05-2.3): retain only the active bounded window of entry bodies in resident memory while TwoSidedDepIndex preserves left and right boundary metadata
			const nextTranscript = new ConversationTranscript(
				conversationId,
				transcript.historyGeneration,
			);
			for (const hole of activeHoles) {
				nextTranscript.markHole(hole.afterEntryId, hole.beforeEntryId, hole.offline ?? true);
			}
			if (entries.length > 0) {
				nextTranscript.merge(entries);
			}
			transcript = nextTranscript;
			residentPayloadBytes = utf8Encoder.encode(JSON.stringify(entries)).byteLength;
		};

		const computeSnapshot = (
			prevRows: readonly TranscriptRow[],
			impactedKeys: readonly string[],
			incomingEntries: readonly TranscriptEntry[] = [],
		): LiveThreadProjectionSnapshot => {
			const candidates =
				incomingEntries.length > 0
					? [...transcript.allEntries(), ...incomingEntries]
					: transcript.allEntries();
			const { entries: windowEntries, startId, endId } = selectBoundedEntries(candidates);
			replaceResidentTranscript(windowEntries);
			const depSummary = depIndex.summarizeWindow(startId, endId, lastVisitedAt);
			const builtRows = buildRowsWindowed(windowEntries, depSummary, {
				...(lastVisitedAt !== undefined ? { lastVisitedAt } : {}),
				holes: activeHoles,
			});
			const hasEarlier = knownFirstEntryId !== null && startId > knownFirstEntryId;
			const hasLater = knownLastEntryId !== null && endId < knownLastEntryId;
			const { rows } = reconcileTranscriptRows(prevRows, [
				...(hasEarlier
					? [
							{
								kind: "earlier" as const,
								key: "history:earlier",
								turn: null,
								at: 0,
								loading: false,
								hasMore: true,
							},
						]
					: []),
				...builtRows,
				...(hasLater
					? [
							{
								kind: "later" as const,
								key: "history:later",
								turn: null,
								at: 0,
								loading: false,
								hasMore: true,
							},
						]
					: []),
			]);
			revision += 1;
			return {
				accountId,
				hostId,
				threadId,
				conversationId,
				historyGeneration: transcript.historyGeneration,
				revision,
				dependencyRevision: depIndex.dependencyRevision,
				rows,
				rowKeys: rows.map((row) => row.key),
				impactedKeys,
				hasEarlier,
				hasLater,
				windowStartEntryId: startId,
				windowEndEntryId: endId,
				residentEntryCount: windowEntries.length,
				residentPayloadBytes,
			};
		};

		let latestSnapshot = computeSnapshot([], [], []);
		const snapshotRef = yield* SubscriptionRef.make<LiveThreadProjectionSnapshot>(latestSnapshot);
		const changes = SubscriptionRef.changes(snapshotRef);
		const subscribers = new Set<(snapshot: LiveThreadProjectionSnapshot) => void>();
		const emitSnapshot = (next: LiveThreadProjectionSnapshot) => {
			for (const listener of subscribers) {
				listener(next);
			}
		};
		const windowChanges = Stream.map(changes, (snap) => ({
			accountId: snap.accountId,
			hostId: snap.hostId,
			threadId: snap.threadId,
			conversationId: snap.conversationId,
			historyGeneration: snap.historyGeneration,
			rowKeys: [...snap.rowKeys],
			revision: snap.revision,
			hasEarlier: snap.hasEarlier,
			hasLater: snap.hasLater,
		}));

		return {
			threadId,
			conversationId,
			windowSize,
			get transcript() {
				return transcript;
			},
			depIndex,
			snapshot: snapshotRef,
			changes,
			windowChanges,
			current: () => SubscriptionRef.get(snapshotRef),
			getSnapshotSync: () => latestSnapshot,
			residentEntryCount: () => transcript.allEntries().length,
			residentPayloadBytes: () => residentPayloadBytes,
			subscribe: (listener) => {
				subscribers.add(listener);
				return () => {
					subscribers.delete(listener);
				};
			},
			ingest: (entries) =>
				Effect.gen(function* () {
					if (entries.length === 0) {
						return { impactedKeys: [], snapshot: latestSnapshot };
					}
					updateKnownBounds(entries);
					const impactedKeys = depIndex.ingest(entries);
					const next = computeSnapshot(latestSnapshot.rows, impactedKeys, entries);
					latestSnapshot = next;
					yield* SubscriptionRef.set(snapshotRef, next);
					emitSnapshot(next);
					return { impactedKeys, snapshot: next };
				}),
			setWindow: (startEntryId, endEntryId) =>
				Effect.gen(function* () {
					windowStart = startEntryId;
					windowEnd = endEntryId;
					let loadedEntries: readonly TranscriptEntry[] = [];
					const targetStart =
						startEntryId ??
						(knownFirstEntryId !== null && knownLastEntryId !== null
							? Math.max(knownFirstEntryId, knownLastEntryId - windowSize + 1)
							: null);
					const targetEnd = endEntryId ?? knownLastEntryId;
					if (loadEntries !== undefined && targetStart !== null && targetEnd !== null) {
						const current = transcript.allEntries();
						const curFirst = current[0]?.entryId;
						const curLast = current[current.length - 1]?.entryId;
						const needsReload =
							current.length === 0 ||
							curFirst === undefined ||
							curLast === undefined ||
							targetStart < curFirst ||
							targetEnd > curLast;
						if (needsReload) {
							loadedEntries = yield* loadEntries({
								startEntryId: targetStart,
								endEntryId: targetEnd,
							});
							if (loadedEntries.length > 0) {
								updateKnownBounds(loadedEntries);
								depIndex.ingest(loadedEntries);
							}
						}
					}
					const next = computeSnapshot(latestSnapshot.rows, [], loadedEntries);
					latestSnapshot = next;
					yield* SubscriptionRef.set(snapshotRef, next);
					emitSnapshot(next);
					return next;
				}),
			rewindTo: (headEntryId) =>
				Effect.gen(function* () {
					const nextGen = transcript.rewindTo(headEntryId);
					activeHoles = activeHoles.filter((hole) => hole.beforeEntryId <= headEntryId);
					depIndex.setHoles(activeHoles);
					depIndex.bumpGeneration(nextGen, headEntryId);
					if (knownFirstEntryId !== null && headEntryId < knownFirstEntryId) {
						knownFirstEntryId = null;
						knownLastEntryId = null;
					} else if (knownLastEntryId !== null && knownLastEntryId > headEntryId) {
						knownLastEntryId = headEntryId;
					}
					if (windowEnd !== null && windowEnd > headEntryId) {
						windowEnd = headEntryId;
					}
					const next = computeSnapshot([], []);
					latestSnapshot = next;
					yield* SubscriptionRef.set(snapshotRef, next);
					emitSnapshot(next);
					return next;
				}),
		};
	});
}

export function createLiveThreadProjection(options: {
	readonly accountId?: string;
	readonly hostId?: string;
	readonly threadId: string;
	readonly conversationId?: string;
	readonly historyGeneration?: number;
	readonly initialEntries?: readonly TranscriptEntry[];
	readonly windowSize?: number;
	readonly windowStartEntryId?: number | null;
	readonly windowEndEntryId?: number | null;
	readonly loadEntries?: TranscriptWindowLoader;
	readonly maxDepIndexKeys?: number;
	readonly lastVisitedAt?: number;
	readonly holes?: readonly MissingHistoryHole[];
}): Effect.Effect<LiveThreadProjection> {
	const coreConfig = {
		accountId: options.accountId ?? "acct_default",
		hostId: options.hostId ?? "host_local",
		threadId: options.threadId,
		conversationId: options.conversationId ?? "conv_1",
		initialGeneration: options.historyGeneration ?? 1,
		windowSize: Math.max(1, Math.floor(options.windowSize ?? DEFAULT_TRANSCRIPT_WINDOW_SIZE)),
		windowStartEntryId: options.windowStartEntryId ?? null,
		windowEndEntryId: options.windowEndEntryId ?? null,
		loadEntries: options.loadEntries,
		maxDepIndexKeys: options.maxDepIndexKeys,
		lastVisitedAt: options.lastVisitedAt,
		holes: options.holes,
	};
	const seedEntries = options.initialEntries;
	return createLiveThreadProjectionCore(coreConfig).pipe(
		Effect.tap((projection) =>
			seedEntries !== undefined && seedEntries.length > 0
				? projection.ingest(seedEntries)
				: Effect.void,
		),
	);
}

interface LiveTailIdentity {
	readonly scopeKey: string;
	readonly threadId: string;
	readonly conversationId?: string | undefined;
	readonly historyGeneration?: number | undefined;
	readonly rowKey?: string | undefined;
}

export interface LiveTailState {
	readonly rowKey: string;
	readonly markdown: string;
	readonly streaming: boolean;
	readonly tokenCount: number;
	readonly revision: number;
	readonly stopReason?: string | undefined;
}

export function encodeLiveTailKey(identity: LiveTailIdentity): string {
	return [
		identity.scopeKey,
		identity.threadId,
		identity.conversationId ?? "default",
		String(identity.historyGeneration ?? 0),
		identity.rowKey ?? "tail",
	].join("\0");
}

function decodeLiveTailKey(encoded: string): LiveTailIdentity {
	const [scopeKey = "", threadId = "", conversationId = "default", genStr = "0", rowKey = "tail"] =
		encoded.split("\0");
	const parsedGen = Number.parseInt(genStr, 10);
	return {
		scopeKey,
		threadId,
		conversationId,
		historyGeneration: Number.isSafeInteger(parsedGen) ? parsedGen : 0,
		rowKey,
	};
}

const liveTailCoreFamily = Atom.family((_tailKey: string) =>
	Atom.make<LiveTailState | null>(null).pipe(Atom.keepAlive),
);

const LiveTailAtomFamily = UiAtom.family(liveTailCoreFamily, {
	name: "hudson/liveTail",
});

function getLiveTailAtom(
	identity: LiveTailIdentity | string,
): Atom.Writable<LiveTailState | null, LiveTailState | null> {
	const key = typeof identity === "string" ? identity : encodeLiveTailKey(identity);
	return liveTailCoreFamily(key);
}

export function setLiveTail(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
	state: LiveTailState | null,
): void {
	registry.set(getLiveTailAtom(identity), state);
}

export function appendLiveTailDelta(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
	delta: string,
	options?: {
		readonly rowKey?: string;
		readonly streaming?: boolean;
		readonly stopReason?: string;
	},
): LiveTailState {
	const atom = getLiveTailAtom(identity);
	const prev = registry.get(atom);
	const rowKey =
		options?.rowKey ??
		prev?.rowKey ??
		(typeof identity === "string" ? decodeLiveTailKey(identity).rowKey : identity.rowKey) ??
		"tail";
	const next: LiveTailState = {
		rowKey,
		markdown: `${prev?.markdown ?? ""}${delta}`,
		streaming: options?.streaming ?? true,
		tokenCount: (prev?.tokenCount ?? 0) + 1,
		revision: (prev?.revision ?? 0) + 1,
		...(options?.stopReason !== undefined ? { stopReason: options.stopReason } : {}),
	};
	registry.set(atom, next);
	return next;
}

export function clearLiveTail(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
): void {
	registry.set(getLiveTailAtom(identity), null);
}

const LiveTailLeafPropsSchema = Schema.Struct({
	tailKey: Schema.String,
	theme: Schema.Literals(["light", "dark"]),
	hydrated: Schema.Boolean,
});

export const LiveTailLeafComponent = Html.component({
	name: "HudsonLiveTailLeaf",
	props: LiveTailLeafPropsSchema,
	model: Schema.Null,
	message: Schema.Never,
	reads: {
		tail: {
			owner: LiveTailAtomFamily,
			select: (_model, props) => props.tailKey,
		},
	},
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		if (!h.props.hydrated) {
			return h.div.attrs({
				"data-slot": "live-tail-placeholder",
				"data-b1-placeholder": "true",
			});
		}
		const tail = h.reads.tail;
		if (tail === null || tail.markdown.length === 0) {
			return h.div.attrs({
				"data-slot": "live-tail-idle",
				"data-tail-key": h.props.tailKey,
			});
		}
		const snapshot: IncrementalMarkdownSnapshot = resolveCachedMarkdownSnapshot(
			`live-tail:${h.props.tailKey}:${tail.rowKey}`,
			tail.markdown,
			tail.streaming,
		);
		return h.article
			.attrs({
				"data-slot": "conversation-row",
				"data-row-kind": "live-tail",
				"data-row-key": tail.rowKey,
				"data-streaming": tail.streaming ? "true" : "false",
				"data-token-count": String(tail.tokenCount),
				"data-tail-revision": String(tail.revision),
			})
			.children(
				MarkdownView(h, {
					snapshot,
					theme: h.props.theme,
					streaming: tail.streaming,
				}),
			);
	},
});

export interface RowRenderInstrumentation {
	readonly recordRowView: (rowKey: string) => void;
	readonly getRowViewCount: (rowKey: string) => number;
	readonly totalRowViews: () => number;
	readonly snapshotCounts: () => Readonly<Record<string, number>>;
	readonly reset: () => void;
}

export function createRowRenderInstrumentation(): RowRenderInstrumentation {
	const counts = new Map<string, number>();
	return {
		recordRowView: (rowKey) => {
			counts.set(rowKey, (counts.get(rowKey) ?? 0) + 1);
		},
		getRowViewCount: (rowKey) => counts.get(rowKey) ?? 0,
		totalRowViews: () => {
			let sum = 0;
			for (const count of counts.values()) sum += count;
			return sum;
		},
		snapshotCounts: () => Object.fromEntries(counts.entries()),
		reset: () => {
			counts.clear();
		},
	};
}

interface AttachmentUploaderService {
	readonly upload: (options: {
		readonly hostId: string;
		readonly threadKey: string;
		readonly attachmentId: string;
		readonly bytes: Uint8Array | null;
		readonly transport: UploadTransportPort;
		readonly partBytes?: number;
		readonly preferRelay?: boolean;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<UploadResult, unknown>;
}

class AttachmentUploader extends Context.Service<AttachmentUploader, AttachmentUploaderService>()(
	"@hudson/app/AttachmentUploader",
) {}

interface ProjectStoreFactoryService {
	readonly open: (
		projectId: string,
		cursor: string,
		fetchCharter: FetchCharterFn,
	) => Effect.Effect<ProjectStoreService, never, Scope.Scope>;
}

class ProjectStoreFactory extends Context.Service<
	ProjectStoreFactory,
	ProjectStoreFactoryService
>()("@hudson/app/ProjectStoreFactory") {}

interface ChiefAccountStoreFactoryService {
	readonly open: (accountId: string, homeHostId: string) => Effect.Effect<ChiefAccountStoreService>;
}

class ChiefAccountStoreFactory extends Context.Service<
	ChiefAccountStoreFactory,
	ChiefAccountStoreFactoryService
>()("@hudson/app/ChiefAccountStoreFactory") {}

class AppAccountScope extends Context.Service<AppAccountScope, AccountScopeKey>()(
	"@hudson/app/AppAccountScope",
) {}

class AppDepartureJournal extends Context.Service<AppDepartureJournal, DepartureJournalService>()(
	"@hudson/app/AppDepartureJournal",
) {}

function departureStaging(ssrMode: boolean): DepartureStagingPort {
	const storage = ssrMode ? undefined : globalThis.localStorage;
	if (storage === undefined) {
		const slots = new Map<string, string>();
		return {
			get: (key) => slots.get(key),
			set: (key, value) => void slots.set(key, value),
			delete: (key) => void slots.delete(key),
			keys: () => [...slots.keys()],
		};
	}
	return {
		get: (key) => storage.getItem(key) ?? undefined,
		set: (key, value) => storage.setItem(key, value),
		delete: (key) => storage.removeItem(key),
		keys: () =>
			Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "").filter(
				Boolean,
			),
	};
}

type HudsonAppServices =
	| AppAccountScope
	| AppDepartureJournal
	| ClientBootGate
	| ClientPersistence
	| DurableOutbox
	| DirectoryService
	| HostQueries
	| DevicePrefsService
	| NotificationRouter
	| ThreadLeaseManager
	| ComposerService
	| AttachmentUploader
	| ProjectStoreFactory
	| ChiefAccountStoreFactory
	| PlatformCapabilities
	| ViewportPlatform
	| ClipboardPlatform
	| NotificationPlatform
	| FilePlatform
	| AudioDictationPlatform
	| SystemLinksPlatform
	| WebServiceWorkerPlatform
	| ShellLayoutPolicy
	| PanelDockStore
	| OverlayStackPolicy
	| HostHistoryAdapter
	| CommandRegistryService
	| CommandPaletteEngine
	| DurableReceiptCoordinator
	| EffectPresentationSession
	| SettingsProbeCoordinator
	| AtomRegistry.AtomRegistry;

interface CreateHudsonAppLayerOptions {
	readonly scope: AccountScopeKey;
	readonly windowId?: string;
	readonly initialHref?: string;
	readonly initialThreadKey?: string;
	readonly initialHostId?: string;
	readonly ssrMode?: boolean;
	readonly keyPlatform?: KeyPlatform;
	readonly desktopSettingsModal?: boolean;
	readonly viewportFacts?: HostViewportFacts;
	readonly sidebarOpen?: boolean;
	readonly sidebarPreferredWidthPx?: number;
	readonly leasePolicy?: ThreadLeasePolicy;
	readonly atomRegistry?: AtomRegistry.AtomRegistry;
	readonly persistence?: ClientPersistenceService;
	readonly persistenceMode?: AppPersistenceMode;
	readonly indexedDbName?: string;
	readonly indexedDB?: IDBFactory;
	readonly hostQueryCall?: HostQueryCallFn;
	readonly notificationSink?: NotificationSink;
	readonly toaster?: AppToaster;
	readonly focusFacts?: () => AppFocusFacts;
	readonly paletteStaticItems?: readonly PaletteItem[];
	readonly paletteSources?: readonly PaletteAsyncSource[];
	readonly browserPlatformOptions?: BrowserPlatformOptions;
	readonly platformLayer?: Layer.Layer<PlatformLayerServices>;
}

interface AppToaster {
	readonly add: (toast: {
		readonly id: string;
		readonly title?: string;
		readonly description?: string;
		readonly type?: string;
		readonly timeout?: number;
		readonly priority?: "low" | "high";
	}) => Effect.Effect<void>;
	readonly close: (id: string) => Effect.Effect<void>;
}

interface AppFocusFacts {
	readonly appFocused: boolean;
	readonly focusedThreadId: string | null;
}

const platformNotificationSink = (
	options: CreateHudsonAppLayerOptions,
): Effect.Effect<
	NotificationSink,
	never,
	NotificationPlatform | PlatformCapabilities | DevicePrefsService
> =>
	Effect.gen(function* () {
		const platform = yield* NotificationPlatform;
		const capabilities = yield* PlatformCapabilities;
		const prefs = yield* DevicePrefsService;
		const deviceKind =
			capabilities.kind === "desktop"
				? "desktop"
				: capabilities.kind === "mobile"
					? "phone"
					: "web";
		const focus = options.focusFacts ?? (() => ({ appFocused: true, focusedThreadId: null }));
		const toaster = options.toaster;
		return {
			policyFor: () => {
				const current = Effect.runSync(SubscriptionRef.get(prefs.prefs)).notifications;
				return { deviceKind, ...focus(), ...current };
			},
			showToast: (notice) =>
				toaster === undefined
					? Effect.void
					: toaster.add({
							id: notice.id,
							title: notice.title,
							...(notice.body.length > 0 ? { description: notice.body } : {}),
							type:
								notice.kind === "failed" || notice.kind === "host_offline" ? "error" : "default",
							timeout: 0,
							priority: notice.kind === "needs_you" ? "high" : "low",
						}),
			withdrawToast: (id) => (toaster === undefined ? Effect.void : toaster.close(id)),
			showSystem: (notice) =>
				Effect.gen(function* () {
					if ((yield* platform.permission()) !== "granted") return;
					yield* platform.show({
						id: notice.id,
						tag: notice.tag,
						title: notice.title,
						...(notice.body.length > 0 ? { body: notice.body } : {}),
						silent: !notice.sound,
					});
				}).pipe(Effect.ignore),
			withdrawSystem: (tag) => platform.withdraw(tag).pipe(Effect.ignore),
			setBadge: (count) => platform.setBadgeCount(count).pipe(Effect.ignore),
		};
	});

function defaultHostQueryCall(): HostQueryCallFn {
	return (hostId, method) =>
		Effect.fail(
			new QueryError({
				code: "detached",
				message: "No host session is attached to this shell.",
				hostId,
				method,
			}),
		);
}

function defaultLeasePolicy(): ThreadLeasePolicy {
	return {
		shell: "desktop",
		metered: false,
		direct: true,
	};
}

export function createHudsonAppLayer(
	options: CreateHudsonAppLayerOptions,
): Layer.Layer<HudsonAppServices, unknown> {
	const atomRegistry = options.atomRegistry ?? AtomRegistry.make();
	const scopeLayer = Layer.succeed(AppAccountScope, options.scope);
	const atomRegistryLayer = Layer.succeed(AtomRegistry.AtomRegistry, atomRegistry);
	const bootGateLayer = ClientBootGateLive({
		ssrMode: options.ssrMode ?? false,
		atomRegistry,
	});

	const persistenceLayer =
		options.persistence !== undefined
			? Layer.succeed(ClientPersistence, options.persistence)
			: Layer.effect(
					ClientPersistence,
					resolveDefaultClientPersistence({
						ssrMode: options.ssrMode ?? false,
						...(options.persistenceMode !== undefined
							? { persistenceMode: options.persistenceMode }
							: {}),
						...(options.indexedDbName !== undefined
							? { indexedDbName: options.indexedDbName }
							: {}),
						...(options.indexedDB !== undefined ? { indexedDB: options.indexedDB } : {}),
					}),
				);

	const outboxLayer = Layer.effect(
		DurableOutbox,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			return yield* createDurableOutbox(options.scope, persistence);
		}),
	).pipe(Layer.provide(persistenceLayer));

	const directoryLayer = Layer.effect(DirectoryService, createDirectoryService());

	const hostQueriesLayer = Layer.effect(
		HostQueries,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			return yield* createHostQueries(options.hostQueryCall ?? defaultHostQueryCall(), persistence);
		}),
	).pipe(Layer.provide(persistenceLayer));

	const devicePrefsLayer = Layer.effect(
		DevicePrefsService,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			return yield* createDevicePrefsService(options.scope, persistence);
		}),
	).pipe(Layer.provide(persistenceLayer));

	const leaseManagerLayer = Layer.effect(
		ThreadLeaseManager,
		createThreadLeaseManager(options.leasePolicy ?? defaultLeasePolicy()),
	);

	const departureLayer = Layer.effect(
		AppDepartureJournal,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			return createDepartureJournal(departureStaging(options.ssrMode ?? false), persistence);
		}),
	).pipe(Layer.provide(persistenceLayer));

	const composerLayer = Layer.effect(
		ComposerService,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			const outbox = yield* DurableOutbox;
			const departures = yield* AppDepartureJournal;
			yield* departures
				.replay(options.scope, yield* mintUuidv7, (entry) =>
					entry.store !== "drafts"
						? Effect.void
						: Effect.gen(function* () {
								const staged = JSON.parse(entry.rawBytes) as StoredDraftRecord;
								const current = yield* persistence.getDraft(options.scope, entry.key);
								const revision = (current?.revision ?? 0) + 1;
								yield* persistence.putDraft(
									{
										...staged,
										revision,
										conflictSignature: computeDraftConflictSignature({
											revision,
											text: staged.text,
											attachments: [],
										}),
									},
									current?.revision ?? 0,
								);
							}),
				)
				.pipe(Effect.ignore);
			return yield* createComposerService({
				scope: options.scope,
				threadKey: options.initialThreadKey ?? "_new_",
				persistence,
				outbox,
			});
		}),
	).pipe(Layer.provide(Layer.mergeAll(persistenceLayer, outboxLayer, departureLayer)));

	const attachmentUploaderLayer = Layer.succeed(AttachmentUploader, {
		upload: (input) => uploadAttachment(input),
	});

	const projectStoreFactoryLayer = Layer.succeed(ProjectStoreFactory, {
		open: (projectId, cursor, fetchCharter) => createProjectStore(projectId, cursor, fetchCharter),
	});

	const chiefAccountStoreFactoryLayer = Layer.succeed(ChiefAccountStoreFactory, {
		open: (accountId, homeHostId) => createChiefAccountStore(accountId, homeHostId),
	});

	const platformLayer: Layer.Layer<PlatformLayerServices> =
		options.platformLayer ?? makeBrowserPlatformLayer(options.browserPlatformOptions);

	const notificationRouterLayer = Layer.effect(
		NotificationRouter,
		Effect.gen(function* () {
			const sink = options.notificationSink ?? (yield* platformNotificationSink(options));
			return yield* createNotificationRouter(sink);
		}),
	).pipe(Layer.provide(Layer.merge(platformLayer, devicePrefsLayer)));

	const shellLayoutLayer = Layer.effect(
		ShellLayoutPolicy,
		createShellLayoutPolicy({
			...(options.viewportFacts !== undefined ? { facts: options.viewportFacts } : {}),
			...(options.sidebarOpen !== undefined ? { sidebarOpen: options.sidebarOpen } : {}),
			...(options.sidebarPreferredWidthPx !== undefined
				? { sidebarPreferredWidthPx: options.sidebarPreferredWidthPx }
				: {}),
		}),
	);

	const panelDockLayer = Layer.effect(PanelDockStore, createPanelDockStore({ atomRegistry }));

	const overlayStackLayer = Layer.effect(OverlayStackPolicy, createOverlayStackPolicy());

	const historyLayer = Layer.effect(
		HostHistoryAdapter,
		createHostHistoryAdapter({
			initialHref: options.initialHref ?? "/",
			desktopSettingsModal: options.desktopSettingsModal ?? true,
		}),
	);

	const commandRegistryLayer = Layer.effect(
		CommandRegistryService,
		Effect.sync(() => new CommandRegistry(options.keyPlatform ?? "mac")),
	);

	const paletteEngineLayer = Layer.effect(
		CommandPaletteEngine,
		createCommandPaletteEngine({
			...(options.paletteStaticItems !== undefined
				? { staticItems: options.paletteStaticItems }
				: {}),
			...(options.paletteSources !== undefined ? { sources: options.paletteSources } : {}),
		}),
	);

	const initialForeground: ForegroundContextToken = {
		windowId: options.windowId ?? "win-1",
		routeHref: options.initialHref ?? "/",
		draftRevision: 0,
	};

	const receiptCoordinatorLayer = Layer.effect(
		DurableReceiptCoordinator,
		Effect.gen(function* () {
			const persistence = yield* ClientPersistence;
			const outbox = yield* DurableOutbox;
			return yield* createDurableReceiptCoordinator({
				scope: options.scope,
				persistence,
				outbox,
				initialForeground,
			});
		}),
	).pipe(Layer.provide(Layer.merge(persistenceLayer, outboxLayer)));

	const presentationSessionLayer = Layer.effect(
		EffectPresentationSession,
		createEffectPresentationSession({
			windowId: options.windowId ?? "win-1",
			accountId: options.scope.accountId,
		}),
	);

	const settingsProbeLayer = Layer.effect(
		SettingsProbeCoordinator,
		createSettingsProbeCoordinator(options.initialHostId ?? "host_local"),
	);

	return Layer.mergeAll(
		scopeLayer,
		departureLayer,
		atomRegistryLayer,
		bootGateLayer,
		persistenceLayer,
		outboxLayer,
		directoryLayer,
		hostQueriesLayer,
		devicePrefsLayer,
		notificationRouterLayer,
		leaseManagerLayer,
		composerLayer,
		attachmentUploaderLayer,
		projectStoreFactoryLayer,
		chiefAccountStoreFactoryLayer,
		platformLayer,
		shellLayoutLayer,
		panelDockLayer,
		overlayStackLayer,
		historyLayer,
		commandRegistryLayer,
		paletteEngineLayer,
		receiptCoordinatorLayer,
		presentationSessionLayer,
		settingsProbeLayer,
	);
}

export type HudsonAppServiceMap = {
	readonly scope: AccountScopeKey;
	readonly departures: DepartureJournalService;
	readonly bootGate: ClientBootGateService;
	readonly persistence: ClientPersistenceService;
	readonly outbox: DurableOutboxService;
	readonly directory: DirectoryServiceApi;
	readonly hostQueries: HostQueriesService;
	readonly devicePrefs: DevicePrefsApi;
	readonly notifications: NotificationRouterService;
	readonly leases: ThreadLeaseManagerService;
	readonly composer: ComposerServiceApi;
	readonly uploader: AttachmentUploaderService;
	readonly projectStores: ProjectStoreFactoryService;
	readonly chiefStores: ChiefAccountStoreFactoryService;
	readonly shellLayout: ShellLayoutPolicyService;
	readonly panelDock: PanelDockStoreService;
	readonly overlayStack: OverlayStackPolicyService;
	readonly history: HostHistoryAdapterService;
	readonly commands: CommandRegistry;
	readonly palette: CommandPaletteEngineService;
	readonly receipts: DurableReceiptCoordinatorService;
	readonly presentationSession: EffectPresentationSessionService;
	readonly settingsProbes: SettingsProbeCoordinatorService;
	readonly atomRegistry: AtomRegistry.AtomRegistry;
};

export const acquireHudsonAppServices: Effect.Effect<
	HudsonAppServiceMap,
	never,
	HudsonAppServices
> = Effect.gen(function* () {
	return {
		scope: yield* AppAccountScope,
		departures: yield* AppDepartureJournal,
		bootGate: yield* ClientBootGate,
		persistence: yield* ClientPersistence,
		outbox: yield* DurableOutbox,
		directory: yield* DirectoryService,
		hostQueries: yield* HostQueries,
		devicePrefs: yield* DevicePrefsService,
		notifications: yield* NotificationRouter,
		leases: yield* ThreadLeaseManager,
		composer: yield* ComposerService,
		uploader: yield* AttachmentUploader,
		projectStores: yield* ProjectStoreFactory,
		chiefStores: yield* ChiefAccountStoreFactory,
		shellLayout: yield* ShellLayoutPolicy,
		panelDock: yield* PanelDockStore,
		overlayStack: yield* OverlayStackPolicy,
		history: yield* HostHistoryAdapter,
		commands: yield* CommandRegistryService,
		palette: yield* CommandPaletteEngine,
		receipts: yield* DurableReceiptCoordinator,
		presentationSession: yield* EffectPresentationSession,
		settingsProbes: yield* SettingsProbeCoordinator,
		atomRegistry: yield* AtomRegistry.AtomRegistry,
	};
});
