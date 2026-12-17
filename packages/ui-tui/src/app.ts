import { Writable } from "node:stream";
import * as Renderer from "@effect/ui/Renderer";
import { type OpenTui, OpenTuiHost } from "@effect/ui-opentui";
import type { OpenTuiTest } from "@effect/ui-opentui/testing";
import {
	type AccountScopeKey,
	buildRowsWindowed,
	type ClientPersistenceService,
	ConversationTranscript,
	createDirectoryService,
	createDurableOutbox,
	createVolatileClientPersistence,
	type DirectoryPatch,
	type DirectoryServiceApi,
	type DurableOutboxService,
	type MissingHistoryHole,
	makeSyntheticThreadKey,
	type NeedsYouGroup,
	type OutboxConflictError,
	type OutboxWirePort,
	type PersistenceError,
	type StoredUiReceiptRecord,
	sortAndGroupNeedsYou,
	type TranscriptEntry,
	type TransportError,
	TwoSidedDepIndex,
} from "@hudson/client";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import type { HostReach, TranscriptRow } from "@hudson/shared/conversation";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import {
	type CommandContext,
	type CommandDefinition,
	type CommandPaletteEngineService,
	CommandRegistry,
	createCommandPaletteEngine,
	createDurableReceiptCoordinator,
	createHostHistoryAdapter,
	createShellLayoutPolicy,
	DEFAULT_KEYBINDINGS,
	type DurableIntentCommitResult,
	type DurableReceiptCoordinatorService,
	type HostHistoryAdapterService,
	INITIAL_COMMAND_CONTEXT,
	type KeyDispatchOutcome,
	type KeyPlatform,
	type PaletteItem,
	type ReceiptCoordinatorError,
	type ShellLayoutPolicyService,
} from "@hudson/ui-logic";
import { createCliRenderer } from "@opentui/core";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { createHudsonTuiComponent, type TuiComponentMessage } from "./component.ts";
import { linkHudsonTuiToDaemon, openDaemonSession } from "./daemon-link.ts";
import {
	createTuiLeaseCoordinator,
	DEFAULT_TUI_LEASE_TTL_MS,
	type TuiLeaseCoordinatorService,
	type TuiOutboxDispatchResult,
} from "./lease.ts";
import { buildStrictTuiThreadSubmitPayload, type TuiComposerWhenBusy } from "./payloads.ts";
import {
	createMockTerminalIoPort,
	createProcessTerminalIoPort,
	createTuiTerminalLifecycle,
	type PtyTakeoverHooks,
	type RawTerminalSize,
	type TerminalIoPort,
	type TerminalSignal,
	type TuiTerminalDimensions,
	type TuiTerminalLifecycleService,
} from "./terminal-lifecycle.ts";
import {
	openTuiKeyToHostKeyEvent,
	TUI_PALETTE_COMMANDS,
	tuiKeyAction,
	unavailableInTerminal,
} from "./tui-commands.ts";
import { tuiThreadTitle } from "./view-text.ts";
import {
	buildTuiDirectoryRows,
	type HudsonTuiViewState,
	type TuiActivePane,
	type TuiDirectoryRowViewModel,
	type TuiLiveTailViewState,
	type TuiPendingInteraction,
} from "./views.ts";

interface ThreadTranscriptStore {
	readonly transcript: ConversationTranscript;
	readonly depIndex: TwoSidedDepIndex;
	readonly holes: readonly MissingHistoryHole[];
	readonly lastVisitedAt?: number | undefined;
}

export type TuiThreadStarter = () => Effect.Effect<string, { readonly message: string }>;

export interface CreateHudsonTuiAppOptions {
	readonly scope?: AccountScopeKey | undefined;
	readonly ownerId?: string | undefined;
	readonly sqlitePath?: string | undefined;
	readonly persistence?: ClientPersistenceService | undefined;
	readonly io?: TerminalIoPort | undefined;
	readonly initialSize?: RawTerminalSize | undefined;
	readonly initialHref?: string | undefined;
	readonly platform?: KeyPlatform | undefined;
	readonly leaseTtlMs?: number | undefined;
	readonly leaseAutoAcquire?: boolean | undefined;
	readonly leaseHeartbeatIntervalMs?: number | null | undefined;
	readonly defaultHostId?: string | undefined;
	readonly ptyHooks?: PtyTakeoverHooks | undefined;
	readonly shell?: string | undefined;
	readonly onSignal?: ((signal: TerminalSignal) => void) | undefined;
	readonly onQuit?: (() => void) | undefined;
}

export interface SubmitTuiComposerOptions {
	readonly clientIntentId?: string | undefined;
	readonly threadId?: string | undefined;
	readonly hostId?: string | undefined;
	readonly whenBusy?: TuiComposerWhenBusy | undefined;
	readonly text?: string | undefined;
}

export interface HudsonTuiApp {
	readonly scope: AccountScopeKey;
	readonly ownerId: string;
	readonly persistence: ClientPersistenceService;
	readonly outbox: DurableOutboxService;
	readonly receipts: DurableReceiptCoordinatorService;
	readonly directory: DirectoryServiceApi;
	readonly layout: ShellLayoutPolicyService;
	readonly history: HostHistoryAdapterService;
	readonly commands: CommandRegistry;
	readonly palette: CommandPaletteEngineService;
	readonly lifecycle: TuiTerminalLifecycleService;
	readonly lease: TuiLeaseCoordinatorService;
	readonly state: SubscriptionRef.SubscriptionRef<HudsonTuiViewState>;
	readonly component: ReturnType<typeof createHudsonTuiComponent>;
	readonly snapshot: () => Effect.Effect<HudsonTuiViewState>;
	readonly syncState: () => Effect.Effect<HudsonTuiViewState>;
	readonly navigate: (href: string) => Effect.Effect<HudsonTuiViewState>;
	readonly openHelp: () => Effect.Effect<HudsonTuiViewState>;
	readonly closeHelp: () => Effect.Effect<HudsonTuiViewState>;
	readonly openPalette: (initialInput?: string) => Effect.Effect<HudsonTuiViewState>;
	readonly closePalette: () => Effect.Effect<HudsonTuiViewState>;
	readonly setPaletteInput: (input: string) => Effect.Effect<HudsonTuiViewState>;
	readonly movePaletteSelection: (delta: number) => Effect.Effect<HudsonTuiViewState>;
	readonly startNewThread: () => Effect.Effect<HudsonTuiViewState>;
	readonly setThreadStarter: (starter: TuiThreadStarter | null) => Effect.Effect<void>;
	readonly applyDirectoryPatch: (patch: DirectoryPatch) => Effect.Effect<HudsonTuiViewState>;
	readonly setHostReach: (hostId: string, reach: HostReach) => Effect.Effect<HudsonTuiViewState>;
	readonly selectThread: (threadId: string) => Effect.Effect<HudsonTuiViewState>;
	readonly setActivePane: (pane: TuiActivePane) => Effect.Effect<HudsonTuiViewState>;
	readonly toggleDirectoryOrder: () => Effect.Effect<HudsonTuiViewState>;
	readonly ingestTranscriptEntries: (
		threadId: string,
		entries: readonly TranscriptEntry[],
		options?: {
			readonly holes?: readonly MissingHistoryHole[] | undefined;
			readonly lastVisitedAt?: number | undefined;
		},
	) => Effect.Effect<readonly TranscriptRow[]>;
	readonly getWindowedRows: (
		threadId: string,
		windowRange?: {
			readonly startEntryId?: number | undefined;
			readonly endEntryId?: number | undefined;
		},
	) => Effect.Effect<readonly TranscriptRow[]>;
	readonly appendStreamingDelta: (
		threadId: string,
		delta: string,
	) => Effect.Effect<TuiLiveTailViewState>;
	readonly finishStreamingTail: (threadId: string) => Effect.Effect<void>;
	readonly setLiveTail: (
		threadId: string,
		tail: { readonly text: string; readonly streaming: boolean } | null,
	) => Effect.Effect<void>;
	readonly setInteractions: (
		threadId: string,
		interactions: readonly TuiPendingInteraction[],
	) => Effect.Effect<void>;
	readonly answerInteraction: (
		approved: boolean,
	) => Effect.Effect<
		DurableIntentCommitResult | null,
		OutboxConflictError | PersistenceError | ReceiptCoordinatorError
	>;
	readonly interruptActiveThread: () => Effect.Effect<
		DurableIntentCommitResult | null,
		OutboxConflictError | PersistenceError | ReceiptCoordinatorError
	>;
	readonly runLocalCommand: (command: string | null) => Effect.Effect<number>;
	readonly submitComposerInput: (text: string) => Effect.Effect<void>;
	readonly setComposerText: (text: string) => Effect.Effect<HudsonTuiViewState>;
	readonly submitComposer: (
		options?: SubmitTuiComposerOptions,
	) => Effect.Effect<
		DurableIntentCommitResult,
		OutboxConflictError | PersistenceError | ReceiptCoordinatorError
	>;
	readonly dispatchOutbox: (
		wire: OutboxWirePort,
		options?: { readonly allowMailboxFallback?: boolean | undefined },
	) => Effect.Effect<TuiOutboxDispatchResult, OutboxConflictError | PersistenceError>;
	readonly handleKeyPress: (
		payload: OpenTui.KeyPayload,
	) => Effect.Effect<{ readonly outcome: KeyDispatchOutcome; readonly quit: boolean }>;
	readonly resize: (cols: number, rows: number) => Effect.Effect<TuiTerminalDimensions>;
	readonly runWithPtyTakeover: <A, E, R>(
		childEffect: Effect.Effect<A, E, R>,
		hooks?: PtyTakeoverHooks,
	) => Effect.Effect<A, E, R>;
	readonly getDirectoryRows: () => Effect.Effect<readonly TuiDirectoryRowViewModel[]>;
	readonly getNeedsYouGroups: () => Effect.Effect<readonly NeedsYouGroup[]>;
}

export function createHudsonTuiApp(
	options?: CreateHudsonTuiAppOptions,
): Effect.Effect<HudsonTuiApp, PersistenceError, Scope.Scope> {
	return Effect.gen(function* () {
		const scope: AccountScopeKey = options?.scope ?? {
			accountId: "acct_default",
			principalId: "prin_tui",
		};
		const ownerId = options?.ownerId ?? `tui-${process.pid}-${mintUuidv7Sync()}`;
		const defaultHostId = options?.defaultHostId ?? "host_local";
		const platform: KeyPlatform =
			options?.platform ?? (process.platform === "darwin" ? "mac" : "other");

		const persistence: ClientPersistenceService = options?.persistence
			? options.persistence
			: options?.sqlitePath !== undefined
				? yield* createSqliteClientPersistence(options.sqlitePath)
				: yield* createVolatileClientPersistence();

		const outbox = yield* createDurableOutbox(scope, persistence);
		const receipts = yield* createDurableReceiptCoordinator({
			scope,
			persistence,
			outbox,
			initialForeground: {
				windowId: ownerId,
				routeHref: options?.initialHref ?? "/",
				draftRevision: 0,
			},
		});
		const directory = yield* createDirectoryService();
		const layout = yield* createShellLayoutPolicy();
		const history = yield* createHostHistoryAdapter({
			initialHref: options?.initialHref ?? "/",
			desktopSettingsModal: true,
		});
		const commands = new CommandRegistry(platform);
		const palette = yield* createCommandPaletteEngine();
		const io = options?.io ?? createProcessTerminalIoPort();
		const lifecycle = yield* createTuiTerminalLifecycle({
			io,
			layoutPolicy: layout,
			initialSize: options?.initialSize,
			onSignal: options?.onSignal,
		});
		const lease = yield* createTuiLeaseCoordinator({
			scope,
			persistence,
			ownerId,
			ttlMs: options?.leaseTtlMs ?? DEFAULT_TUI_LEASE_TTL_MS,
			autoAcquire: options?.leaseAutoAcquire ?? true,
			heartbeatIntervalMs: options?.leaseHeartbeatIntervalMs ?? null,
		});

		const reachByHostRef = yield* Ref.make<Map<string, HostReach>>(new Map());
		const directoryOrderRef = yield* Ref.make<"activity" | "host">("activity");
		const activeThreadIdRef = yield* Ref.make<string | null>(null);
		const activePaneRef = yield* Ref.make<TuiActivePane>("directory");
		const composerTextRef = yield* Ref.make<string>("");
		const latestReceiptRef = yield* Ref.make<StoredUiReceiptRecord | null>(null);
		const transcriptsRef = yield* Ref.make<Map<string, ThreadTranscriptStore>>(new Map());
		const liveTailsRef = yield* Ref.make<Map<string, TuiLiveTailViewState>>(new Map());
		const interactionsRef = yield* Ref.make<Map<string, readonly TuiPendingInteraction[]>>(
			new Map(),
		);
		const selectedNeedsYouIndexRef = yield* Ref.make<number>(0);
		const helpOpenRef = yield* Ref.make<boolean>(false);
		const paletteIndexRef = yield* Ref.make<number>(0);
		const newThreadDraftRef = yield* Ref.make<boolean>(false);
		const threadStarterRef = yield* Ref.make<TuiThreadStarter | null>(null);
		const hiddenNeedsYouIdsRef = yield* Ref.make<Set<string>>(new Set());
		const statusNoticeRef = yield* Ref.make<string | null>(null);
		const intentSeqRef = yield* Ref.make<number>(0);
		const revisionRef = yield* Ref.make<number>(0);

		const computeTranscriptRows = (
			threadId: string | null,
			windowRange?: {
				readonly startEntryId?: number | undefined;
				readonly endEntryId?: number | undefined;
			},
		): Effect.Effect<readonly TranscriptRow[]> =>
			Effect.gen(function* () {
				if (threadId === null) return [];
				const store = (yield* Ref.get(transcriptsRef)).get(threadId);
				if (!store) return [];
				const snap = store.transcript.snapshot();
				const allEntries = snap.segments.flatMap((seg) => seg.entries);
				if (allEntries.length === 0) return [];
				const firstEntry = allEntries[0];
				const lastEntry = allEntries[allEntries.length - 1];
				if (!firstEntry || !lastEntry) return [];
				const startId = windowRange?.startEntryId ?? firstEntry.entryId;
				const endId = windowRange?.endEntryId ?? lastEntry.entryId;
				const windowEntries = allEntries.filter(
					(entry) => entry.entryId >= startId && entry.entryId <= endId,
				);
				const summary = store.depIndex.summarizeWindow(startId, endId, store.lastVisitedAt);
				return buildRowsWindowed(windowEntries, summary, {
					holes: store.holes,
					...(store.lastVisitedAt !== undefined ? { lastVisitedAt: store.lastVisitedAt } : {}),
				});
			});

		const buildStateSnapshot = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				const revision = yield* Ref.updateAndGet(revisionRef, (r) => r + 1);
				const nowMs = yield* Clock.currentTimeMillis;
				const dimensions = yield* SubscriptionRef.get(lifecycle.dimensions);
				const layoutSnap = yield* SubscriptionRef.get(layout.snapshot);
				const historySnap = yield* SubscriptionRef.get(history.snapshot);
				const leaseSnap = yield* SubscriptionRef.get(lease.state);
				const dirSnap = yield* SubscriptionRef.get(directory.snapshot);
				const paletteSnap = yield* SubscriptionRef.get(palette.state);
				const activeThreadId = yield* Ref.get(activeThreadIdRef);
				const transcriptRows = yield* computeTranscriptRows(activeThreadId);
				const liveTail =
					activeThreadId !== null
						? ((yield* Ref.get(liveTailsRef)).get(activeThreadId) ?? null)
						: null;
				const pendingOutbox = yield* outbox.listPending().pipe(Effect.orElseSucceed(() => []));

				return {
					revision,
					dimensions,
					layout: layoutSnap,
					history: historySnap,
					lease: leaseSnap,
					directory: dirSnap,
					reachByHost: new Map(yield* Ref.get(reachByHostRef)),
					directoryOrder: yield* Ref.get(directoryOrderRef),
					activeThreadId,
					activePane: yield* Ref.get(activePaneRef),
					nowMs,
					transcriptRows,
					liveTail,
					interactions:
						activeThreadId !== null
							? ((yield* Ref.get(interactionsRef)).get(activeThreadId) ?? [])
							: [],
					composerText: yield* Ref.get(composerTextRef),
					pendingOutboxCount: pendingOutbox.length,
					latestReceipt: yield* Ref.get(latestReceiptRef),
					palette: paletteSnap,
					selectedNeedsYouIndex: yield* Ref.get(selectedNeedsYouIndexRef),
					helpOpen: yield* Ref.get(helpOpenRef),
					paletteIndex: yield* Ref.get(paletteIndexRef),
					newThreadDraft: yield* Ref.get(newThreadDraftRef),
					hiddenNeedsYouIds: new Set(yield* Ref.get(hiddenNeedsYouIdsRef)),
					statusNotice: yield* Ref.get(statusNoticeRef),
				};
			});

		const initialState = yield* buildStateSnapshot();
		let currentStateSync: HudsonTuiViewState = initialState;
		const stateRef = yield* SubscriptionRef.make<HudsonTuiViewState>(initialState);

		const syncState = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				const next = yield* buildStateSnapshot();
				currentStateSync = next;
				yield* SubscriptionRef.set(stateRef, next);
				return next;
			});

		const refreshPaletteItems = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const dirSnap = yield* SubscriptionRef.get(directory.snapshot);
				const cmdItems: PaletteItem[] = commands.commands.flatMap((cmd) =>
					TUI_PALETTE_COMMANDS.has(cmd.id)
						? [
								{
									kind: "command",
									id: cmd.id,
									title: cmd.title,
									context: cmd.category,
									...(cmd.keywords ? { keywords: cmd.keywords } : {}),
								},
							]
						: [],
				);
				const threadItems: PaletteItem[] = Array.from(dirSnap.threads.values()).map((t) => ({
					kind: "thread",
					id: t.threadId,
					title: tuiThreadTitle(t),
					host: dirSnap.hosts.get(t.hostId)?.name ?? t.hostId,
				}));
				yield* palette.setStaticItems([...cmdItems, ...threadItems]);
			});

		const navigate = (href: string): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				const snap = yield* history.push(href);
				yield* receipts.setForeground({
					windowId: ownerId,
					routeHref: snap.current.href,
					draftRevision: 0,
				});
				if (snap.current.parsed.route._tag === "Thread") {
					yield* Ref.set(activeThreadIdRef, snap.current.parsed.route.params.threadId);
					yield* Ref.set(newThreadDraftRef, false);
					yield* Ref.set(activePaneRef, "main");
				} else if (snap.current.parsed.pathname === "/needs-you") {
					yield* Ref.set(activePaneRef, "main");
				}
				return yield* syncState();
			});

		const openHelp = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				if ((yield* SubscriptionRef.get(palette.state)).open) yield* palette.close();
				yield* Ref.set(helpOpenRef, true);
				yield* Ref.set(activePaneRef, "main");
				return yield* syncState();
			});

		const closeHelp = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.set(helpOpenRef, false);
				yield* Ref.set(activePaneRef, "composer");
				return yield* syncState();
			});

		const openPalette = (initialInput = ""): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* refreshPaletteItems();
				yield* Ref.set(helpOpenRef, false);
				yield* Ref.set(paletteIndexRef, 0);
				const activeThreadId = yield* Ref.get(activeThreadIdRef);
				yield* palette.open({
					threadId: activeThreadId,
					originFocusId: yield* Ref.get(activePaneRef),
					initialInput,
				});
				yield* Ref.set(activePaneRef, "palette");
				return yield* syncState();
			});

		const closePalette = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* palette.close();
				yield* Ref.set(activePaneRef, "main");
				return yield* syncState();
			});

		const setPaletteInput = (input: string): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* palette.setInput(input);
				yield* Ref.set(paletteIndexRef, 0);
				return yield* syncState();
			});

		const movePaletteSelection = (delta: number): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				const count = (yield* SubscriptionRef.get(palette.state)).groups.reduce(
					(sum, group) => sum + group.items.length,
					0,
				);
				yield* Ref.update(paletteIndexRef, (index) =>
					count === 0 ? 0 : Math.max(0, Math.min(count - 1, index + delta)),
				);
				return yield* syncState();
			});

		const startNewThread = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				if ((yield* SubscriptionRef.get(palette.state)).open) yield* palette.close();
				yield* Ref.set(helpOpenRef, false);
				yield* Ref.set(newThreadDraftRef, true);
				yield* Ref.set(activeThreadIdRef, null);
				yield* Ref.set(activePaneRef, "composer");
				yield* Ref.set(statusNoticeRef, null);
				yield* history.push("/");
				return yield* syncState();
			});

		const selectThread = (threadId: string): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.set(activeThreadIdRef, threadId);
				yield* Ref.set(newThreadDraftRef, false);
				yield* Ref.set(helpOpenRef, false);
				yield* Ref.set(activePaneRef, "composer");
				yield* history.push(`/t/${encodeURIComponent(threadId)}`);
				return yield* syncState();
			});

		const setActivePane = (pane: TuiActivePane): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.set(activePaneRef, pane);
				return yield* syncState();
			});

		const toggleDirectoryOrder = (): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.update(directoryOrderRef, (cur) => (cur === "activity" ? "host" : "activity"));
				return yield* syncState();
			});

		const applyDirectoryPatch = (patch: DirectoryPatch): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				const snap = yield* directory.applyPatch(patch);
				const currentActive = yield* Ref.get(activeThreadIdRef);
				if (
					currentActive === null &&
					!(yield* Ref.get(newThreadDraftRef)) &&
					snap.threads.size > 0
				) {
					const first = snap.threads.keys().next();
					if (!first.done) {
						yield* Ref.set(activeThreadIdRef, first.value);
					}
				}
				yield* refreshPaletteItems();
				return yield* syncState();
			});

		const setHostReach = (hostId: string, reach: HostReach): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.update(reachByHostRef, (prev) => {
					const next = new Map(prev);
					next.set(hostId, reach);
					return next;
				});
				return yield* syncState();
			});

		const ingestTranscriptEntries = (
			threadId: string,
			entries: readonly TranscriptEntry[],
			ingestOptions?: {
				readonly holes?: readonly MissingHistoryHole[] | undefined;
				readonly lastVisitedAt?: number | undefined;
			},
		): Effect.Effect<readonly TranscriptRow[]> =>
			Effect.gen(function* () {
				const existingMap = yield* Ref.get(transcriptsRef);
				let store = existingMap.get(threadId);
				if (!store) {
					store = {
						transcript: new ConversationTranscript(threadId, 1),
						depIndex: new TwoSidedDepIndex({ conversationId: threadId, historyGeneration: 1 }),
						holes: ingestOptions?.holes ?? [],
						lastVisitedAt: ingestOptions?.lastVisitedAt,
					};
				}
				store.transcript.merge(entries);
				store.depIndex.ingest(entries);
				const nextHoles = ingestOptions?.holes ?? store.holes;
				if (ingestOptions?.holes !== undefined) {
					store.depIndex.setHoles(ingestOptions.holes);
				}
				const nextStore: ThreadTranscriptStore = {
					transcript: store.transcript,
					depIndex: store.depIndex,
					holes: nextHoles,
					lastVisitedAt: ingestOptions?.lastVisitedAt ?? store.lastVisitedAt,
				};
				yield* Ref.update(transcriptsRef, (prev) => {
					const next = new Map(prev);
					next.set(threadId, nextStore);
					return next;
				});
				yield* syncState();
				return yield* computeTranscriptRows(threadId);
			});

		const appendStreamingDelta = (
			threadId: string,
			delta: string,
		): Effect.Effect<TuiLiveTailViewState> =>
			Effect.gen(function* () {
				const currentMap = yield* Ref.get(liveTailsRef);
				const prev = currentMap.get(threadId);
				const nextTail: TuiLiveTailViewState = {
					threadId,
					text: `${prev?.text ?? ""}${delta}`,
					streaming: true,
					chunkCount: (prev?.chunkCount ?? 0) + 1,
				};
				yield* Ref.update(liveTailsRef, (map) => {
					const next = new Map(map);
					next.set(threadId, nextTail);
					return next;
				});
				yield* syncState();
				return nextTail;
			});

		const finishStreamingTail = (threadId: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* Ref.update(liveTailsRef, (map) => {
					const next = new Map(map);
					next.delete(threadId);
					return next;
				});
				yield* syncState();
			});

		const setLiveTail = (
			threadId: string,
			tail: { readonly text: string; readonly streaming: boolean } | null,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* Ref.update(liveTailsRef, (map) => {
					const next = new Map(map);
					if (tail === null) next.delete(threadId);
					else
						next.set(threadId, {
							threadId,
							text: tail.text,
							streaming: tail.streaming,
							chunkCount: (map.get(threadId)?.chunkCount ?? 0) + 1,
						});
					return next;
				});
				yield* syncState();
			});

		const setInteractions = (
			threadId: string,
			interactions: readonly TuiPendingInteraction[],
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* Ref.update(interactionsRef, (map) => new Map(map).set(threadId, interactions));
				if (threadId === (yield* Ref.get(activeThreadIdRef))) {
					const pane = yield* Ref.get(activePaneRef);
					const typing = (yield* Ref.get(composerTextRef)).length > 0;
					if (interactions.length > 0 && (pane === "main" || (pane === "composer" && !typing)))
						yield* Ref.set(activePaneRef, "dock");
					if (interactions.length === 0 && pane === "dock")
						yield* Ref.set(activePaneRef, "composer");
				}
				yield* syncState();
			});

		const submitThreadIntent = (
			kind: "interrupt" | "answer",
			operationKind: "thread.interrupt" | "interaction.answer",
			payload: Readonly<Record<string, unknown>>,
			notice: string,
		) =>
			Effect.gen(function* () {
				const threadId = yield* Ref.get(activeThreadIdRef);
				if (threadId === null) return null;
				const thread = (yield* SubscriptionRef.get(directory.snapshot)).threads.get(threadId);
				const intentIndex = yield* Ref.updateAndGet(intentSeqRef, (n) => n + 1);
				const result = yield* receipts.submitDurableIntent({
					clientIntentId: `${ownerId}:${kind}:${intentIndex}`,
					hostId: thread?.hostId ?? defaultHostId,
					threadId,
					operationKind,
					targetKey: makeSyntheticThreadKey(threadId),
					payload:
						kind === "interrupt" ? { thread: threadId, ...payload } : { threadId, ...payload },
					hasAttachments: false,
				});
				yield* Ref.set(statusNoticeRef, notice);
				yield* syncState();
				return result;
			});

		const answerInteraction = (approved: boolean) =>
			Effect.gen(function* () {
				const threadId = yield* Ref.get(activeThreadIdRef);
				const open =
					threadId === null ? [] : ((yield* Ref.get(interactionsRef)).get(threadId) ?? []);
				const pending = open[0];
				if (threadId === null || pending === undefined) return null;
				const result = yield* submitThreadIntent(
					"answer",
					"interaction.answer",
					{
						interactionId: pending.id,
						revision: pending.revision,
						resolution: { kind: "approval", decision: approved ? "allow_once" : "deny" },
					},
					`${approved ? "Allowed" : "Denied"} ${pending.title}`,
				);
				yield* setInteractions(threadId, open.slice(1));
				return result;
			});

		const interruptActiveThread = () =>
			submitThreadIntent("interrupt", "thread.interrupt", { queue: "keep" }, "Stopping Hudson");

		const runLocalCommand = (command: string | null): Effect.Effect<number> =>
			Effect.gen(function* () {
				const shell = options?.shell ?? process.env.SHELL ?? "/bin/sh";
				const argv = command === null ? [shell] : [shell, "-c", command];
				const exitCode = yield* lifecycle.runWithPtyTakeover(
					Effect.gen(function* () {
						const code = yield* Effect.promise(
							() => Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"] }).exited,
						);
						if (command !== null)
							yield* Effect.promise(() =>
								io.awaitReturn(`\r\n[exit ${code}] Press Enter to return to Hudson`),
							);
						return code;
					}),
					options?.ptyHooks,
				);
				yield* Ref.set(statusNoticeRef, `${command ?? shell} exited with code ${exitCode}`);
				yield* syncState();
				return exitCode;
			});

		const submitComposerInput = (text: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				const trimmed = text.trim();
				if (trimmed.length === 0) return;
				if (trimmed.startsWith("!")) {
					yield* Ref.set(composerTextRef, "");
					yield* runLocalCommand(trimmed.slice(1).trim() || null);
					return;
				}
				let threadId = yield* Ref.get(activeThreadIdRef);
				if (threadId === null) {
					const starter = yield* Ref.get(threadStarterRef);
					if (!(yield* Ref.get(newThreadDraftRef)) || starter === null) {
						yield* Ref.set(
							statusNoticeRef,
							starter === null
								? "Hudson is not connected to the daemon, so it cannot start a thread"
								: "Pick a thread with Alt+↑↓ or press Ctrl+N to start a new one",
						);
						yield* syncState();
						return;
					}
					yield* Ref.set(statusNoticeRef, "Starting a new thread…");
					yield* syncState();
					const started = yield* Effect.result(starter());
					if (started._tag === "Failure") {
						yield* Ref.set(statusNoticeRef, `Could not start a thread: ${started.failure.message}`);
						yield* syncState();
						return;
					}
					threadId = started.success;
					yield* selectThread(threadId);
				}
				yield* submitComposer({ text: trimmed, threadId }).pipe(
					Effect.catch((error) =>
						Ref.set(statusNoticeRef, `Message not queued: ${error.message}`).pipe(
							Effect.andThen(syncState()),
							Effect.asVoid,
						),
					),
					Effect.asVoid,
				);
			});

		const setComposerText = (text: string): Effect.Effect<HudsonTuiViewState> =>
			Effect.gen(function* () {
				yield* Ref.set(composerTextRef, text);
				return yield* syncState();
			});

		const submitComposer = (
			submitOptions?: SubmitTuiComposerOptions,
		): Effect.Effect<
			DurableIntentCommitResult,
			OutboxConflictError | PersistenceError | ReceiptCoordinatorError
		> =>
			Effect.gen(function* () {
				const rawText = (submitOptions?.text ?? (yield* Ref.get(composerTextRef))).trim();
				const threadId =
					submitOptions?.threadId ?? (yield* Ref.get(activeThreadIdRef)) ?? "thr_tui_default";
				const dirSnap = yield* SubscriptionRef.get(directory.snapshot);
				const thread = dirSnap.threads.get(threadId);
				const hostId = submitOptions?.hostId ?? thread?.hostId ?? defaultHostId;
				const intentIndex = yield* Ref.updateAndGet(intentSeqRef, (n) => n + 1);
				const clientIntentId = submitOptions?.clientIntentId ?? `${ownerId}:intent:${intentIndex}`;

				const strictPayload = buildStrictTuiThreadSubmitPayload({
					threadId,
					text: rawText.length > 0 ? rawText : "ping",
					whenBusy: submitOptions?.whenBusy ?? "followUp",
				});

				const result = yield* receipts.submitDurableIntent({
					clientIntentId,
					hostId,
					threadId,
					operationKind: "thread.message",
					targetKey: makeSyntheticThreadKey(threadId),
					payload: strictPayload,
					hasAttachments: false,
				});

				yield* Ref.set(composerTextRef, "");
				yield* Ref.set(latestReceiptRef, result.receipt);
				yield* Ref.set(statusNoticeRef, null);
				yield* syncState();
				return result;
			});

		const dispatchOutbox = (
			wire: OutboxWirePort,
			dispatchOptions?: { readonly allowMailboxFallback?: boolean | undefined },
		): Effect.Effect<TuiOutboxDispatchResult, OutboxConflictError | PersistenceError> =>
			Effect.gen(function* () {
				const res = yield* lease.dispatchOutboxOnce(outbox, wire, dispatchOptions);
				const latest = yield* Ref.get(latestReceiptRef);
				if (latest !== null) {
					const refreshed = yield* persistence.getUiReceipt(
						scope,
						latest.operationKind,
						latest.targetKey,
						latest.requestId,
					);
					if (refreshed !== null) {
						yield* Ref.set(latestReceiptRef, refreshed);
					}
				}
				if (res.restoredDrafts > 0)
					yield* Ref.set(
						statusNoticeRef,
						"A message could not be sent and is back in the composer",
					);
				yield* syncState();
				return res;
			});

		const getDirectoryRows = (): Effect.Effect<readonly TuiDirectoryRowViewModel[]> =>
			Effect.gen(function* () {
				const snap = yield* SubscriptionRef.get(stateRef);
				return buildTuiDirectoryRows({
					directory: snap.directory,
					reachByHost: snap.reachByHost,
					order: snap.directoryOrder,
					nowMs: snap.nowMs,
					activeThreadId: snap.activeThreadId,
				});
			});

		const getNeedsYouGroups = (): Effect.Effect<readonly NeedsYouGroup[]> =>
			Effect.gen(function* () {
				const dirSnap = yield* SubscriptionRef.get(directory.snapshot);
				const hidden = yield* Ref.get(hiddenNeedsYouIdsRef);
				return sortAndGroupNeedsYou(
					Array.from(dirSnap.attention.values()),
					dirSnap.projects,
					hidden,
				);
			});

		const registerDefaultCommands = (): void => {
			const seen = new Set<string>();
			for (const binding of DEFAULT_KEYBINDINGS) {
				if (seen.has(binding.id)) continue;
				seen.add(binding.id);
				const runCommand = (): Effect.Effect<void> => {
					switch (binding.id) {
						case "app.palette":
						case "app.search":
							return openPalette(binding.id === "app.palette" ? ">" : "").pipe(Effect.asVoid);
						case "app.keyboard-shortcuts":
							return Effect.flatMap(Ref.get(helpOpenRef), (open) =>
								open ? closeHelp() : openHelp(),
							).pipe(Effect.asVoid);
						case "thread.new":
							return startNewThread().pipe(Effect.asVoid);
						case "attention.open":
							return navigate("/needs-you").pipe(Effect.asVoid);
						case "chief.open":
							return Effect.gen(function* () {
								const dir = yield* SubscriptionRef.get(directory.snapshot);
								const chief = [...dir.threads.values()].find((t) => t.kind === "chief");
								if (chief) yield* selectThread(chief.threadId);
							});
						case "focus.next":
						case "focus.previous":
							return Effect.flatMap(SubscriptionRef.get(stateRef), (snap) =>
								setActivePane(snap.activePane === "composer" ? "directory" : "composer"),
							).pipe(Effect.asVoid);
						case "app.back":
							return history.back().pipe(Effect.andThen(syncState()), Effect.asVoid);
						case "app.forward":
							return history.forward().pipe(Effect.andThen(syncState()), Effect.asVoid);
						case "sidebar.toggle":
							return Effect.gen(function* () {
								const cur = yield* SubscriptionRef.get(layout.snapshot);
								yield* layout.setSidebarOpen(!cur.sidebar.open);
								yield* syncState();
							});
						case "list.toggle-order":
							return toggleDirectoryOrder().pipe(Effect.asVoid);
						case "composer.focus":
							return setActivePane("composer").pipe(Effect.asVoid);
						case "composer.send":
							return Effect.void;
						case "composer.stop":
							return interruptActiveThread().pipe(Effect.ignore);
						case "request.focus":
							return setActivePane("dock").pipe(Effect.asVoid);
						case "request.choose.1":
						case "request.submit":
							return answerInteraction(true).pipe(Effect.ignore);
						case "request.choose.2":
						case "request.deny":
							return answerInteraction(false).pipe(Effect.ignore);
						case "panel.terminal.toggle":
						case "panel.terminal.new":
							return runLocalCommand(null).pipe(Effect.asVoid);
						case "thread.next":
						case "thread.previous":
							return Effect.gen(function* () {
								const rows = yield* getDirectoryRows();
								if (rows.length === 0) return;
								const active = yield* Ref.get(activeThreadIdRef);
								const idx = rows.findIndex((r) => r.threadId === active);
								const delta = binding.id === "thread.next" ? 1 : -1;
								const nextIdx = idx < 0 ? 0 : (idx + delta + rows.length) % rows.length;
								const target = rows[nextIdx];
								if (target) {
									yield* selectThread(target.threadId);
								}
							});
						default:
							return Ref.set(statusNoticeRef, unavailableInTerminal(binding.label)).pipe(
								Effect.andThen(syncState()),
								Effect.asVoid,
							);
					}
				};
				const def: CommandDefinition = {
					id: binding.id,
					title: binding.label,
					category: binding.category,
					...(binding.when !== undefined ? { when: binding.when } : {}),
					run: () => runCommand(),
				};
				commands.register(def);
			}
		};

		registerDefaultCommands();
		yield* refreshPaletteItems();

		const buildCommandContext = (): Effect.Effect<CommandContext> =>
			Effect.gen(function* () {
				const snap = yield* SubscriptionRef.get(stateRef);
				const pane = snap.activePane;
				return {
					...INITIAL_COMMAND_CONTEXT,
					inputFocus: pane === "composer" || pane === "palette",
					composerFocus: pane === "composer",
					composerEmpty: snap.composerText.length === 0,
					listFocus: pane === "directory",
					dockFocus: pane === "dock",
					overlayOpen: snap.palette.open || snap.helpOpen,
					threadOpen: snap.activeThreadId !== null,
					threadRunning: snap.liveTail !== null,
					"surface.desktop": true,
					"surface.web": false,
					"class.compact": snap.layout.widthClass === "compact",
				};
			});

		const handleKeyPress = (
			payload: OpenTui.KeyPayload,
		): Effect.Effect<{ readonly outcome: KeyDispatchOutcome; readonly quit: boolean }> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const snap = yield* SubscriptionRef.get(stateRef);
				if (payload.key === "escape" || payload.key === "esc") {
					if (snap.palette.open) {
						yield* closePalette();
						return {
							outcome: { kind: "matched", commandId: "palette.close", keystroke: "Escape" },
							quit: false,
						};
					}
					if (snap.helpOpen) {
						yield* closeHelp();
						return {
							outcome: { kind: "matched", commandId: "help.close", keystroke: "Escape" },
							quit: false,
						};
					}
				}
				if (
					!payload.editable &&
					!payload.ctrl &&
					!payload.meta &&
					!payload.option &&
					payload.key === "q"
				) {
					return {
						outcome: { kind: "matched", commandId: "app.quit", keystroke: "q" },
						quit: true,
					};
				}

				const ctx = yield* buildCommandContext();
				const action = tuiKeyAction(payload, snap);
				if (action?.kind === "palette-move") {
					yield* movePaletteSelection(action.delta);
					return {
						outcome: { kind: "matched", commandId: "palette.move", keystroke: payload.key },
						quit: false,
					};
				}
				if (action !== undefined) {
					if (snap.palette.open) yield* closePalette();
					if (action.kind === "thread") yield* selectThread(action.id);
					const res = action.kind === "command" ? commands.command(action.id)?.run(ctx) : undefined;
					if (Effect.isEffect(res)) yield* res;
					return {
						outcome: { kind: "matched", commandId: action.id, keystroke: payload.key },
						quit: false,
					};
				}
				const hostEvent = openTuiKeyToHostKeyEvent(payload);
				const outcome = commands.dispatchKeyEvent(hostEvent, ctx, nowMs, payload.editable);
				if (outcome.kind === "matched") {
					const cmd = commands.command(outcome.commandId);
					if (cmd) {
						const res = cmd.run(ctx);
						if (Effect.isEffect(res)) {
							yield* res;
						}
					}
				}
				return { outcome, quit: false };
			});

		const resize = (cols: number, rows: number): Effect.Effect<TuiTerminalDimensions> =>
			Effect.gen(function* () {
				const dims = yield* lifecycle.resize(cols, rows);
				yield* syncState();
				return dims;
			});

		const component = createHudsonTuiComponent({
			state: stateRef,
			getCurrentSync: () => currentStateSync,
			selectThread,
			setComposerText,
			submitComposerInput,
			setPaletteInput,
			closePalette,
			closeHelp,
			handleKeyPress,
			resize,
			onQuit: options?.onQuit,
		});

		return {
			scope,
			ownerId,
			persistence,
			outbox,
			receipts,
			directory,
			layout,
			history,
			commands,
			palette,
			lifecycle,
			lease,
			state: stateRef,
			component,
			snapshot: () => SubscriptionRef.get(stateRef),
			syncState,
			navigate,
			openHelp,
			closeHelp,
			openPalette,
			closePalette,
			setPaletteInput,
			movePaletteSelection,
			startNewThread,
			setThreadStarter: (starter) => Ref.set(threadStarterRef, starter),
			applyDirectoryPatch,
			setHostReach,
			selectThread,
			setActivePane,
			toggleDirectoryOrder,
			ingestTranscriptEntries,
			getWindowedRows: (threadId, windowRange) => computeTranscriptRows(threadId, windowRange),
			appendStreamingDelta,
			finishStreamingTail,
			setLiveTail,
			setInteractions,
			answerInteraction,
			interruptActiveThread,
			runLocalCommand,
			submitComposerInput,
			setComposerText,
			submitComposer,
			dispatchOutbox,
			handleKeyPress,
			resize,
			runWithPtyTakeover: (childEffect, hooks) => lifecycle.runWithPtyTakeover(childEffect, hooks),
			getDirectoryRows,
			getNeedsYouGroups,
		};
	});
}

export interface RunHudsonTuiOptions extends CreateHudsonTuiAppOptions {
	readonly daemonJsonPath?: string | undefined;
	readonly threadId?: string | undefined;
}

export function runHudsonTui(
	options?: RunHudsonTuiOptions,
): Effect.Effect<void, PersistenceError | TransportError> {
	return Effect.scoped(
		Effect.gen(function* () {
			const io = options?.io ?? createProcessTerminalIoPort();
			const ttlMs = options?.leaseTtlMs ?? DEFAULT_TUI_LEASE_TTL_MS;
			const done = yield* Deferred.make<void>();
			const renderer = yield* Effect.acquireRelease(
				Effect.promise(() =>
					createCliRenderer({ onDestroy: () => Deferred.doneUnsafe(done, Exit.void) }),
				),
				(created) =>
					Effect.promise(async () => {
						if (!created.isDestroyed) created.destroy();
						await created.closed;
					}),
			);
			const app = yield* createHudsonTuiApp({
				...options,
				io,
				platform: options?.platform ?? "other",
				leaseHeartbeatIntervalMs:
					options?.leaseHeartbeatIntervalMs ?? Math.max(1_000, Math.floor(ttlMs / 3)),
				ptyHooks: {
					onSuspendRenderer: () => Effect.promise(() => renderer.suspend()),
					onResumeRenderer: () => Effect.promise(() => renderer.resume()),
				},
				onSignal: (signal) => {
					options?.onSignal?.(signal);
					if (!renderer.isDestroyed) renderer.destroy();
				},
			});
			if (options?.daemonJsonPath !== undefined) {
				const session = yield* openDaemonSession(options.daemonJsonPath);
				yield* linkHudsonTuiToDaemon(app, session, { threadId: options.threadId });
			}
			yield* Renderer.mount(app.component, {}, renderer.root).pipe(
				Effect.provide(OpenTuiHost.layerFromRenderer(renderer)),
			);
			yield* Deferred.await(done);
		}),
	);
}

export interface RenderTuiFrameOptions {
	readonly width?: number | undefined;
	readonly height?: number | undefined;
}

export function mountHudsonTuiTest(
	app: HudsonTuiApp,
	options?: RenderTuiFrameOptions,
): Effect.Effect<
	OpenTuiTest.MountedApp<
		{ readonly revision: number },
		Schema.Schema.Type<typeof TuiComponentMessage>,
		Record<string, never>
	>,
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const snap = yield* app.snapshot();
		const width = options?.width ?? snap.dimensions.cols;
		const height = options?.height ?? snap.dimensions.rows;
		yield* app.resize(width, height);
		const stdout = Object.assign(
			new Writable({
				write(_chunk, _encoding, done) {
					done();
				},
			}),
			{ columns: width, rows: height, isTTY: true, getColorDepth: () => 24 },
		);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				stdout.destroy();
			}),
		);
		const testing = yield* Effect.promise(() => import("@effect/ui-opentui/testing"));
		return yield* testing.OpenTuiTest.mount(
			app.component,
			{},
			{ width, height, stdout: stdout as NodeJS.WriteStream },
		);
	});
}

export function renderTuiFrame(
	app: HudsonTuiApp,
	options?: RenderTuiFrameOptions,
): Effect.Effect<string> {
	return Effect.scoped(
		Effect.gen(function* () {
			const mounted = yield* mountHudsonTuiTest(app, options);
			return yield* mounted.render;
		}),
	);
}

export function createHeadlessHudsonTuiApp(
	options?: Omit<CreateHudsonTuiAppOptions, "io">,
): Effect.Effect<
	{
		readonly app: HudsonTuiApp;
		readonly io: ReturnType<typeof createMockTerminalIoPort>;
	},
	PersistenceError,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const io = createMockTerminalIoPort({
			cols: options?.initialSize?.cols,
			rows: options?.initialSize?.rows,
			isTty: true,
		});
		const app = yield* createHudsonTuiApp({
			...options,
			io,
		});
		return { app, io };
	});
}
