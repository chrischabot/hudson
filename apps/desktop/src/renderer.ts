import {
	bindOwnerRoom,
	type CreateHudsonAppControllerOptions,
	createLiveThreadProjection,
	type LiveThreadProjection,
	type LiveThreadProjectionSnapshot,
	type MountedHudsonApp,
	mountHudsonApp,
	ownerRoomOptions,
	resolveDefaultClientPersistence,
} from "@hudson/app";
import type { DirectoryPatch, TranscriptEntry } from "@hudson/client";
import type { PersistenceError } from "@hudson/client/errors";
import type { OutboxWirePort } from "@hudson/client/outbox";
import type { ClientPersistenceService, LeaseToken } from "@hudson/client/persistence";
import type { PlatformOs } from "@hudson/platform/capabilities";
import {
	DESKTOP_IPC_BRIDGE_VERSION,
	type DesktopDirectoryRestoreEvent,
	type DesktopIpcBridgeService,
	desktopSupportedCarriers,
	desktopTitleBarInset,
	validateDesktopIpcChannel,
} from "@hudson/platform/desktop-ipc";
import { makePlatformError } from "@hudson/platform/errors";
import { openOwnerRoom } from "@hudson/platform/owner-room";
import type { TranscriptRow } from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	createDesktopMultiWindowCoordinator,
	type DesktopBroadcastHub,
	type DesktopMultiWindowCoordinatorService,
	type DesktopThemeSync,
	type MultiWindowDispatchResult,
	type WebLockCoordinatorPort,
} from "./multi-window.ts";
import {
	createDesktopIpcBridgeFromPreload,
	type DesktopPreloadBridge,
	readWindowDesktopPreloadBridge,
} from "./preload.ts";
import {
	attachRendererDirectoryPort,
	type DesktopMessagePort,
	type DesktopUtilityConnectorService,
} from "./utility-connector.ts";

type RestoreCatchUpLoader = (
	event: DesktopDirectoryRestoreEvent,
) => Effect.Effect<readonly TranscriptEntry[] | undefined, unknown>;

export interface MountDesktopRendererOptions {
	readonly windowId?: string;
	readonly os?: PlatformOs;
	readonly serviceAvailable?: boolean;
	readonly appOptions?: CreateHudsonAppControllerOptions;
	readonly ipcBridge?: DesktopIpcBridgeService;
	readonly preloadBridge?: DesktopPreloadBridge;
	readonly utilityConnector?: DesktopUtilityConnectorService;
	readonly directoryPort?: DesktopMessagePort;
	readonly locks?: WebLockCoordinatorPort;
	readonly broadcastHub?: DesktopBroadcastHub;
	readonly broadcastChannelName?: string;
	readonly onDirectoryRestore?: (event: DesktopDirectoryRestoreEvent) => void;
	readonly onRestoreCatchUp?: RestoreCatchUpLoader;
	readonly onThemeSync?: (theme: DesktopThemeSync) => void;
	readonly onAccountErase?: (reason?: string) => void;
}

export interface DesktopRendererHandle {
	readonly windowId: string;
	readonly mounted: MountedHudsonApp;
	readonly ipcBridge: DesktopIpcBridgeService;
	readonly multiWindow: DesktopMultiWindowCoordinatorService;
	readonly directoryPort: DesktopMessagePort | null;
	readonly bindThreadProjection: (
		threadId: string,
		projection: LiveThreadProjection,
	) => Effect.Effect<void>;
	readonly refreshThreadFromHead: (
		threadId: string,
		head: number,
		at?: number,
	) => Effect.Effect<void>;
	readonly whenRestoreSettled: () => Effect.Effect<void>;
	readonly restoredEvents: () => Effect.Effect<readonly DesktopDirectoryRestoreEvent[]>;
	readonly reconciledHeadForThread: (threadId: string) => Effect.Effect<number | undefined>;
	readonly dispatchOutboxIfLeader: (
		wire: OutboxWirePort,
		options?: { readonly leaseTtlMs?: number; readonly allowMailboxFallback?: boolean },
	) => Effect.Effect<MultiWindowDispatchResult, unknown>;
	readonly dispose: () => Effect.Effect<void>;
}

function isLiveThreadProjection(
	source: LiveThreadProjection | Stream.Stream<LiveThreadProjectionSnapshot>,
): source is LiveThreadProjection {
	return (
		typeof source === "object" &&
		source !== null &&
		"rewindTo" in source &&
		typeof source.rewindTo === "function" &&
		"transcript" in source
	);
}

function pruneRowsAboveHead(
	rows: readonly TranscriptRow[],
	head: number,
): readonly TranscriptRow[] {
	const kept: TranscriptRow[] = [];
	for (const row of rows) {
		if ("entryId" in row && typeof row.entryId === "number" && row.entryId > head) {
			continue;
		}
		if (row.kind === "gap") {
			if (row.after >= head) {
				continue;
			}
			kept.push(row.upTo > head ? { ...row, upTo: head } : row);
			continue;
		}
		if (row.kind === "later" && row.afterEntryId !== undefined && row.afterEntryId >= head) {
			continue;
		}
		kept.push(row);
	}

	const survivingTurns = new Set<string>();
	for (const row of kept) {
		if (row.kind !== "turn-head" && row.kind !== "day-divider" && row.turn !== null) {
			survivingTurns.add(row.turn);
		}
	}

	const withoutOrphanTurnHeads = kept.filter(
		(row) => row.kind !== "turn-head" || row.turn === null || survivingTurns.has(row.turn),
	);

	const finalRows: TranscriptRow[] = [];
	for (let i = 0; i < withoutOrphanTurnHeads.length; i += 1) {
		const row = withoutOrphanTurnHeads[i];
		if (row === undefined) continue;
		if (row.kind === "day-divider") {
			const nextRow = withoutOrphanTurnHeads[i + 1];
			if (nextRow === undefined || nextRow.kind === "day-divider") {
				continue;
			}
		}
		finalRows.push(row);
	}

	return finalRows;
}

function createUnavailableDesktopIpcBridge(
	os: PlatformOs,
	serviceAvailable: boolean,
): DesktopIpcBridgeService {
	return {
		bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
		isAvailable: () => Effect.succeed(false),
		validateChannel: validateDesktopIpcChannel,
		invoke: (channel) =>
			Effect.fail(
				makePlatformError("unavailable", "Desktop Electron IPC bridge is not attached.", {
					channel,
				}),
			),
		subscribe: (channel) =>
			Stream.fromEffect(
				Effect.fail(
					makePlatformError("unavailable", "Desktop Electron IPC bridge is not attached.", {
						channel,
					}),
				),
			),
		publishEvent: (channel) =>
			Effect.fail(
				makePlatformError("unavailable", "Desktop Electron IPC bridge is not attached.", {
					channel,
				}),
			),
		supportedCarriers: () => desktopSupportedCarriers(os, serviceAvailable),
		titleBarInset: (_os, sidebarOpen, fullscreen) =>
			desktopTitleBarInset(os, sidebarOpen, fullscreen),
	};
}

function applyTitleBarInsetToDocument(
	doc: Document,
	ipcBridge: DesktopIpcBridgeService,
	os: PlatformOs,
	sidebarOpen: boolean,
	fullscreen: boolean,
): void {
	const inset = ipcBridge.titleBarInset(os, sidebarOpen, fullscreen);
	const rootEl = doc.documentElement;
	if (rootEl !== null && rootEl !== undefined) {
		if (inset.left > 0) {
			rootEl.setAttribute("data-mac-window-controls", "true");
		} else {
			rootEl.removeAttribute("data-mac-window-controls");
		}
		rootEl.style.setProperty("--hudson-titlebar-left", `${inset.left}px`);
		rootEl.style.setProperty("--hudson-titlebar-right", `${inset.right}px`);
		rootEl.style.setProperty("--hudson-titlebar-height", `${inset.height}px`);
	}
}

export function mountDesktopRenderer(
	container: HTMLElement,
	options: MountDesktopRendererOptions = {},
): Effect.Effect<DesktopRendererHandle> {
	return Effect.gen(function* () {
		const os = options.os ?? "macos";
		const serviceAvailable = options.serviceAvailable ?? os !== "windows";
		const ownerDoc = container.ownerDocument;
		const win = ownerDoc.defaultView;

		const preload = options.preloadBridge ?? readWindowDesktopPreloadBridge(win ?? undefined);
		const ipcBridge: DesktopIpcBridgeService =
			options.ipcBridge ??
			(preload !== null
				? yield* createDesktopIpcBridgeFromPreload(preload)
				: createUnavailableDesktopIpcBridge(os, serviceAvailable));

		const bridgeAvailable = yield* ipcBridge.isAvailable();
		const initialWindowState = bridgeAvailable
			? yield* ipcBridge
					.invoke<{
						readonly windowId?: unknown;
						readonly sidebar?: unknown;
						readonly fullscreen?: unknown;
					}>("hudson:window:state")
					.pipe(Effect.catch(() => Effect.succeed(undefined)))
			: undefined;

		const appScope = yield* Scope.make();
		return yield* Effect.gen(function* () {
			const rawRoom =
				win && ownerDoc.documentElement.hasAttribute("data-hudson-room")
					? yield* Effect.promise(() => openOwnerRoom(win))
					: undefined;
			const bridgeWindowId =
				typeof initialWindowState?.windowId === "string" && initialWindowState.windowId.length > 0
					? initialWindowState.windowId
					: undefined;
			const windowId =
				options.windowId ??
				options.appOptions?.windowId ??
				bridgeWindowId ??
				(rawRoom !== undefined && typeof win?.crypto?.randomUUID === "function"
					? `desktop-win-${win.crypto.randomUUID()}`
					: "desktop-win-1");

			let multiWindowReady: DesktopMultiWindowCoordinatorService | undefined;
			let leaderActive = false;
			let rendererDisposed = false;
			let pendingLeaderDrain = false;
			let drainInFlight = false;
			let drainPending = false;
			let activeDrainFiber: Fiber.Fiber<void, unknown> | null = null;
			let pendingFollowerNotifyId: string | undefined;
			const pendingFollowerRequestIds = new Set<string>();

			const notifyFollowerEnqueued = (requestId: string): void => {
				if (rendererDisposed) return;
				if (multiWindowReady === undefined) {
					pendingFollowerNotifyId = requestId;
					return;
				}
				Effect.runFork(multiWindowReady.notifyOutboxEnqueued(requestId).pipe(Effect.ignore));
			};

			interface ActiveOutboxLease {
				token: LeaseToken | null;
				readonly waiters: Array<() => void>;
			}
			const activeOutboxLeases = new Map<string, ActiveOutboxLease>();
			const wakeAllOutboxWaiters = (): void => {
				for (const entry of activeOutboxLeases.values()) {
					const waiters = entry.waiters.splice(0);
					for (const wake of waiters) wake();
				}
			};
			const isOutboxLock = (lockName: string): boolean => lockName.startsWith("hudson:outbox:");

			const wrapOutboxPersistence = (base: ClientPersistenceService): ClientPersistenceService => {
				let txDepth = 0;
				const txFollowerPutRequestIds: string[] = [];
				return {
					...base,
					withTransaction: (eff) =>
						base
							.withTransaction(
								Effect.acquireUseRelease(
									Effect.sync(() => {
										txDepth += 1;
									}),
									() => eff,
									() =>
										Effect.sync(() => {
											txDepth = Math.max(0, txDepth - 1);
										}),
								),
							)
							.pipe(
								Effect.tap(() =>
									Effect.sync(() => {
										if (txDepth === 0 && txFollowerPutRequestIds.length > 0) {
											const ids = txFollowerPutRequestIds.splice(0);
											if (!leaderActive && !rendererDisposed) {
												const lastId = ids[ids.length - 1];
												if (lastId !== undefined) notifyFollowerEnqueued(lastId);
											}
										}
									}),
								),
								Effect.onError(() =>
									Effect.sync(() => {
										if (txDepth === 0) txFollowerPutRequestIds.length = 0;
									}),
								),
							),
					putOutbox: (record, clearDraftIfRevision, uiReceipt) =>
						base.putOutbox(record, clearDraftIfRevision, uiReceipt).pipe(
							Effect.tap((stored) =>
								Effect.sync(() => {
									if (!leaderActive && !rendererDisposed) {
										pendingFollowerRequestIds.add(stored.requestId);
										if (txDepth > 0) {
											txFollowerPutRequestIds.push(stored.requestId);
										} else {
											notifyFollowerEnqueued(stored.requestId);
										}
									}
								}),
							),
						),
					acquireLease: (
						lockName: string,
						ownerId: string,
						ttlMs: number,
					): Effect.Effect<LeaseToken | null, PersistenceError> => {
						if (!isOutboxLock(lockName)) {
							return base.acquireLease(lockName, ownerId, ttlMs);
						}
						return Effect.gen(function* () {
							for (;;) {
								if (rendererDisposed) return null;
								if (!leaderActive) {
									if (multiWindowReady === undefined) pendingLeaderDrain = true;
									const pendingId = pendingFollowerRequestIds.values().next().value;
									if (pendingId !== undefined) notifyFollowerEnqueued(pendingId);
									return null;
								}
								const current = activeOutboxLeases.get(lockName);
								if (current !== undefined) {
									if (
										current.token === null ||
										(yield* Clock.currentTimeMillis) <= current.token.expiresAt
									) {
										yield* Effect.callback<void>((resume) => {
											const wake = () => resume(Effect.void);
											current.waiters.push(wake);
											return Effect.sync(() => {
												const idx = current.waiters.indexOf(wake);
												if (idx >= 0) current.waiters.splice(idx, 1);
											});
										});
										continue;
									}
									activeOutboxLeases.delete(lockName);
									const staleWaiters = current.waiters.splice(0);
									for (const wake of staleWaiters) wake();
								}
								const entry: ActiveOutboxLease = { token: null, waiters: [] };
								activeOutboxLeases.set(lockName, entry);
								const releaseReservation = () => {
									if (activeOutboxLeases.get(lockName) === entry) {
										activeOutboxLeases.delete(lockName);
										const waiters = entry.waiters.splice(0);
										for (const wake of waiters) wake();
									}
								};
								const token = yield* base
									.acquireLease(lockName, "hudson-desktop-outbox-leader", ttlMs)
									.pipe(
										Effect.onExit((exit) =>
											Effect.sync(() => {
												if (Exit.isFailure(exit) || exit.value === null) {
													releaseReservation();
												}
											}),
										),
									);
								if (token === null) {
									return null;
								}
								if (rendererDisposed || !leaderActive) {
									yield* base.releaseLease(token).pipe(Effect.ignore);
									releaseReservation();
									return null;
								}
								entry.token = token;
								return token;
							}
						});
					},
					renewLease: (token, ttlMs) => {
						if (!isOutboxLock(token.lockName)) {
							return base.renewLease(token, ttlMs);
						}
						return base.renewLease(token, ttlMs).pipe(
							Effect.tap((renewed) =>
								Effect.sync(() => {
									if (renewed !== null) {
										const entry = activeOutboxLeases.get(token.lockName);
										if (entry !== undefined && entry.token === token) {
											entry.token = renewed;
										}
									}
								}),
							),
						);
					},
					releaseLease: (token) => {
						if (!isOutboxLock(token.lockName)) {
							return base.releaseLease(token);
						}
						return base.releaseLease(token).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									const entry = activeOutboxLeases.get(token.lockName);
									if (
										entry !== undefined &&
										entry.token?.electionGeneration === token.electionGeneration
									) {
										activeOutboxLeases.delete(token.lockName);
										const waiters = entry.waiters.splice(0);
										for (const wake of waiters) wake();
									}
								}),
							),
						);
					},
				};
			};

			const basePersistence =
				options.appOptions?.persistence ??
				(yield* resolveDefaultClientPersistence({
					ssrMode: options.appOptions?.ssrMode ?? false,
					...(options.appOptions?.persistenceMode !== undefined
						? { persistenceMode: options.appOptions.persistenceMode }
						: {}),
					...(options.appOptions?.indexedDbName !== undefined
						? { indexedDbName: options.appOptions.indexedDbName }
						: {}),
					...(options.appOptions?.indexedDB !== undefined
						? { indexedDB: options.appOptions.indexedDB }
						: {}),
				}).pipe(Scope.provide(appScope)));
			const persistence = wrapOutboxPersistence(basePersistence);

			let fencedRoomWire: OutboxWirePort | undefined;
			const gatedWire: OutboxWirePort | undefined =
				rawRoom !== undefined
					? {
							accepts: (record) => fencedRoomWire?.accepts?.(record) ?? false,
							send: (record) =>
								fencedRoomWire?.send(record) ??
								Effect.succeed({
									kind: "unknown" as const,
									reason: "Desktop multi-window coordinator is not initialized.",
								}),
							reconcile: (record) =>
								fencedRoomWire?.reconcile(record) ?? Effect.succeed({ kind: "unknown" as const }),
							onSettled: (requestId, outcome) =>
								fencedRoomWire?.onSettled?.(requestId, outcome) ?? Effect.void,
							...(rawRoom.wire.putMailbox !== undefined
								? { putMailbox: rawRoom.wire.putMailbox }
								: {}),
						}
					: undefined;
			const room = rawRoom && gatedWire ? { ...rawRoom, wire: gatedWire } : undefined;

			const mounted = yield* mountHudsonApp(container, {
				...options.appOptions,
				windowId,
				persistence,
				desktopSettingsModal: options.appOptions?.desktopSettingsModal ?? true,
				rootDocument: options.appOptions?.rootDocument ?? ownerDoc,
				...ownerRoomOptions(room, options.appOptions?.workspace),
				...(room && win ? { initialHref: win.location.pathname } : {}),
			});
			const releaseRoom =
				room && win ? yield* bindOwnerRoom(win, ownerDoc, mounted, room, appScope) : undefined;

			const liveProjections = new Map<string, LiveThreadProjection>();
			if (options.appOptions?.threadProjections !== undefined) {
				for (const [threadId, source] of Object.entries(options.appOptions.threadProjections)) {
					if (isLiveThreadProjection(source)) {
						liveProjections.set(threadId, source);
					}
				}
			}

			let currentFullscreen = initialWindowState?.fullscreen === true;
			if (
				typeof initialWindowState?.sidebar === "boolean" &&
				initialWindowState.sidebar !== mounted.controller.getState().sidebarState.open
			) {
				yield* mounted.controller.setSidebarOpen(initialWindowState.sidebar).pipe(Effect.ignore);
			}
			applyTitleBarInsetToDocument(
				ownerDoc,
				ipcBridge,
				os,
				mounted.controller.getState().sidebarState.open,
				currentFullscreen,
			);

			const restoredEventsRef = yield* Ref.make<readonly DesktopDirectoryRestoreEvent[]>([]);
			const reconciledHeadsRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
			const pendingRestoreTasks = new Set<Promise<void>>();

			const restoreEpochs = new Map<string, number>();
			const windowReloads = new Map<string, Fiber.Fiber<LiveThreadProjectionSnapshot>>();

			const reconcileThreadSyncToHead = (event: DesktopDirectoryRestoreEvent) => {
				const { id: threadId, head, at } = event;
				Effect.runSync(
					Ref.update(restoredEventsRef, (prev) => [...prev, event]).pipe(
						Effect.andThen(
							Ref.update(reconciledHeadsRef, (prev) => {
								const next = new Map(prev);
								next.set(event.id, event.head);
								return next;
							}),
						),
					),
				);
				const epoch = (restoreEpochs.get(threadId) ?? 0) + 1;
				restoreEpochs.set(threadId, epoch);
				windowReloads.get(threadId)?.interruptUnsafe();
				windowReloads.delete(threadId);
				mounted.controller.clearStreamingTail(threadId);

				let needsAsyncWindowReload = false;
				const projection = liveProjections.get(threadId);
				if (projection !== undefined) {
					const entries = projection.transcript.allEntries();
					const hasStaleAboveHead = entries.some((entry) => entry.entryId > head);
					if (hasStaleAboveHead) {
						Effect.runSync(projection.rewindTo(head));
					}
					const currentEntries = projection.transcript.allEntries();
					const maxEntryId = currentEntries[currentEntries.length - 1]?.entryId ?? 0;
					if (head > 0 && (currentEntries.length === 0 || maxEntryId < head)) {
						needsAsyncWindowReload = true;
					}
				} else {
					const existingThread = mounted.controller.getState().workspace.threads[threadId];
					if (existingThread !== undefined) {
						const prunedRows = pruneRowsAboveHead(existingThread.rows, head);
						const rowsChanged =
							prunedRows.length !== existingThread.rows.length ||
							prunedRows.some((row, idx) => row !== existingThread.rows[idx]);
						if (rowsChanged) {
							mounted.controller.reconcileThreadRows(threadId, prunedRows);
							mounted.controller.updateWorkspace((prev) => {
								const cur = prev.threads[threadId];
								if (cur === undefined) return prev;
								return {
									...prev,
									threads: {
										...prev.threads,
										[threadId]: {
											...cur,
											historyGeneration: cur.historyGeneration + 1,
										},
									},
								};
							});
						}
					}
				}

				mounted.controller.updateWorkspace((prev) => {
					const nextNowMs = Math.max(prev.nowMs, at);
					const existingDirThread = prev.directory.threads.get(threadId);
					if (existingDirThread === undefined) {
						if (nextNowMs === prev.nowMs) return prev;
						return { ...prev, nowMs: nextNowMs };
					}
					const nextThreads = new Map(prev.directory.threads);
					nextThreads.set(threadId, {
						...existingDirThread,
						rev: existingDirThread.rev + 1,
						head,
						restore: { at, headEntryId: head },
						lastActivityAt: Math.max(existingDirThread.lastActivityAt, at),
					});
					return {
						...prev,
						nowMs: nextNowMs,
						directory: {
							...prev.directory,
							seq: prev.directory.seq + 1,
							threads: nextThreads,
						},
					};
				});

				return { epoch, needsWindowReload: needsAsyncWindowReload };
			};

			const runAsyncRestoreCatchUp = (
				event: DesktopDirectoryRestoreEvent,
				restore: { readonly epoch: number; readonly needsWindowReload: boolean },
			): Effect.Effect<void> =>
				Effect.gen(function* () {
					const isCurrent = () => restore.epoch === restoreEpochs.get(event.id);
					if (!isCurrent()) return;
					const projection = liveProjections.get(event.id);
					if (projection !== undefined && restore.needsWindowReload && event.head > 0) {
						const startEntryId = Math.max(1, event.head - projection.windowSize + 1);
						const reload = yield* Effect.forkChild(projection.setWindow(startEntryId, event.head));
						windowReloads.set(event.id, reload);
						const exit = yield* Fiber.await(reload);
						if (!isCurrent()) return;
						windowReloads.delete(event.id);
						if (exit._tag === "Failure") return yield* Effect.failCause(exit.cause);
					}

					if (options.onRestoreCatchUp !== undefined) {
						const catchUpResult = yield* options.onRestoreCatchUp(event).pipe(Effect.result);
						if (!isCurrent()) return;
						if (catchUpResult._tag === "Success" && Array.isArray(catchUpResult.success)) {
							const boundedEntries = catchUpResult.success.filter(
								(entry) => entry.entryId <= event.head,
							);
							const activeProjection = liveProjections.get(event.id);
							if (activeProjection !== undefined) {
								if (boundedEntries.length > 0) {
									yield* activeProjection.ingest(boundedEntries);
								}
							} else {
								const state = mounted.controller.getState();
								const existing = state.workspace.threads[event.id];
								const freshProjection = yield* createLiveThreadProjection({
									accountId: mounted.controller.scope.accountId,
									hostId: existing?.hostId ?? state.workspace.settings.hostId,
									threadId: event.id,
									conversationId: existing?.conversationId ?? "conv_1",
									historyGeneration: (existing?.historyGeneration ?? 0) + 1,
									initialEntries: boundedEntries,
								});
								if (!isCurrent()) return;
								liveProjections.set(event.id, freshProjection);
								yield* mounted.controller.bindThreadProjection(event.id, freshProjection);
							}
						}
					}

					mounted.refresh();
				});

			const applyDirectoryPatchToWorkspace = (patch: DirectoryPatch): void => {
				mounted.controller.updateWorkspace((prev) => {
					const nextThreads = new Map(prev.directory.threads);
					const nextHosts = new Map(prev.directory.hosts);
					if (patch.full === true) {
						nextThreads.clear();
						nextHosts.clear();
					}
					if (patch.threads !== undefined) {
						for (const thread of patch.threads) {
							nextThreads.set(thread.threadId, thread);
						}
					}
					if (patch.hosts !== undefined) {
						for (const host of patch.hosts) {
							nextHosts.set(host.hostId, host);
						}
					}
					if (patch.removed !== undefined) {
						for (const removal of patch.removed) {
							if (removal.kind === "thread") {
								nextThreads.delete(removal.id);
							} else if (removal.kind === "host") {
								nextHosts.delete(removal.id);
							}
						}
					}
					return {
						...prev,
						directory: {
							...prev.directory,
							seq: Math.max(prev.directory.seq, patch.seq ?? prev.directory.seq),
							threads: nextThreads,
							hosts: nextHosts,
						},
					};
				});
			};

			const scheduleRestore = (event: DesktopDirectoryRestoreEvent): void => {
				// invariant(G-07/BP06): apply directory restore catch-up and invalidate stale thread entries above head without dropping queued turns or resetting active host sessions.
				const restore = reconcileThreadSyncToHead(event);
				options.onDirectoryRestore?.(event);
				mounted.refresh();

				if (restore.needsWindowReload || options.onRestoreCatchUp !== undefined) {
					const task = Effect.runPromise(runAsyncRestoreCatchUp(event, restore))
						.catch(() => {})
						.finally(() => {
							pendingRestoreTasks.delete(task);
						});
					pendingRestoreTasks.add(task);
				}
			};

			const resolveEffectiveTheme = (theme: DesktopThemeSync): "light" | "dark" =>
				theme === "system"
					? win?.matchMedia?.("(prefers-color-scheme: dark)").matches
						? "dark"
						: "light"
					: theme;
			let lastTheme: "light" | "dark" = mounted.controller.getState().theme;
			let preferredTheme: DesktopThemeSync = lastTheme;
			ownerDoc.documentElement?.setAttribute("data-theme", lastTheme);
			let lastSidebarOpen = mounted.controller.getState().sidebarState.open;
			let lastAccountErased = false;
			let applyingRemoteTheme = false;
			let applyingRemoteErase = false;
			const runLeaderDrainLoop: Effect.Effect<void> = Effect.gen(function* () {
				while (
					!rendererDisposed &&
					leaderActive &&
					multiWindowReady !== undefined &&
					rawRoom !== undefined
				) {
					drainPending = false;
					yield* multiWindowReady.dispatchOutboxIfLeader(rawRoom.wire).pipe(Effect.ignore);
					if (!drainPending) {
						drainInFlight = false;
						break;
					}
				}
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						drainInFlight = false;
						activeDrainFiber = null;
						if (
							drainPending &&
							!rendererDisposed &&
							leaderActive &&
							multiWindowReady !== undefined &&
							rawRoom !== undefined
						) {
							drainPending = false;
							triggerLeaderDrain();
						}
					}),
				),
			);
			const triggerLeaderDrain = () => {
				if (rawRoom === undefined || rendererDisposed) return;
				if (multiWindowReady === undefined) {
					pendingLeaderDrain = true;
					return;
				}
				if (!leaderActive) return;
				if (drainInFlight) {
					drainPending = true;
					return;
				}
				drainInFlight = true;
				drainPending = false;
				activeDrainFiber = Effect.runFork(runLeaderDrainLoop);
			};

			const multiWindow = yield* createDesktopMultiWindowCoordinator({
				windowId,
				scope: mounted.controller.scope,
				outbox: mounted.controller.outbox,
				initialTheme: lastTheme,
				...(options.broadcastChannelName !== undefined
					? { channelName: options.broadcastChannelName }
					: {}),
				...(options.locks !== undefined ? { locks: options.locks } : {}),
				...(options.broadcastHub !== undefined ? { broadcastHub: options.broadcastHub } : {}),
				onLeaderChange: (isLeader) => {
					leaderActive = isLeader && !rendererDisposed;
					if (!leaderActive) {
						wakeAllOutboxWaiters();
						return;
					}
					pendingFollowerRequestIds.clear();
					triggerLeaderDrain();
				},
				onOutboxEnqueued: () => {
					triggerLeaderDrain();
				},
				onReceiptBroadcast: (msg) => {
					pendingFollowerRequestIds.delete(msg.requestId);
					mounted.refresh();
				},
				onDirectoryRestore: scheduleRestore,
				onDirectoryBroadcast: (msg) => {
					if (msg.restoreAt !== undefined) return;
					if (msg.threadId !== undefined && msg.head !== undefined) {
						scheduleRestore({ kind: "restore", id: msg.threadId, head: msg.head, at: msg.atMs });
					} else {
						mounted.refresh();
					}
				},
				onThemeBroadcast: (theme) => {
					preferredTheme = theme;
					const resolvedTheme = resolveEffectiveTheme(theme);
					ownerDoc.documentElement?.setAttribute("data-theme", resolvedTheme);
					applyingRemoteTheme = true;
					try {
						lastTheme = resolvedTheme;
						mounted.controller.updateWorkspace((prev) =>
							prev.settings.theme === resolvedTheme
								? prev
								: { ...prev, settings: { ...prev.settings, theme: resolvedTheme } },
						);
					} finally {
						applyingRemoteTheme = false;
					}
					options.onThemeSync?.(theme);
					mounted.refresh();
				},
				onAccountErase: (reason) => {
					leaderActive = false;
					drainPending = false;
					wakeAllOutboxWaiters();
					applyingRemoteErase = true;
					try {
						lastAccountErased = true;
						mounted.controller.setDeploymentNotice({
							status: "ready",
							message: reason ?? "Account erased on another window.",
							reason: reason ?? "account_erased",
							canReload: true,
						});
					} finally {
						applyingRemoteErase = false;
					}
					options.onAccountErase?.(reason);
					mounted.refresh();
				},
			});
			multiWindowReady = multiWindow;
			if (pendingFollowerNotifyId !== undefined && !leaderActive && !rendererDisposed) {
				const pendingId = pendingFollowerNotifyId;
				pendingFollowerNotifyId = undefined;
				Effect.runFork(multiWindow.notifyOutboxEnqueued(pendingId).pipe(Effect.ignore));
			} else {
				pendingFollowerNotifyId = undefined;
			}
			if (rawRoom !== undefined) {
				fencedRoomWire = multiWindow.fenceOutboxWire(rawRoom.wire);
				if (pendingLeaderDrain) {
					pendingLeaderDrain = false;
					triggerLeaderDrain();
				}
			}

			const unsubscribeController = mounted.controller.subscribe(() => {
				const state = mounted.controller.getState();
				if (state.theme !== lastTheme) {
					lastTheme = state.theme;
					ownerDoc.documentElement?.setAttribute("data-theme", state.theme);
					if (!applyingRemoteTheme) {
						preferredTheme = state.theme;
						Effect.runFork(multiWindow.broadcastThemeChange(state.theme).pipe(Effect.ignore));
						if (preload !== null) {
							Effect.runFork(ipcBridge.invoke("hudson:theme:set", state.theme).pipe(Effect.ignore));
						}
					}
				}
				if (state.sidebarState.open !== lastSidebarOpen) {
					lastSidebarOpen = state.sidebarState.open;
					applyTitleBarInsetToDocument(ownerDoc, ipcBridge, os, lastSidebarOpen, currentFullscreen);
					if (preload !== null) {
						Effect.runFork(
							ipcBridge.invoke("hudson:window:sidebar", lastSidebarOpen).pipe(Effect.ignore),
						);
					}
				}
				const erasedNow = state.deploymentNotice.reason === "account_erased";
				if (erasedNow && !lastAccountErased && !applyingRemoteErase) {
					lastAccountErased = true;
					Effect.runFork(
						multiWindow.broadcastAccountErase(state.deploymentNotice.reason).pipe(Effect.ignore),
					);
				} else if (!erasedNow) {
					lastAccountErased = false;
				}
			});

			const runDesktopCommand = (commandId: string): void => {
				const registered = mounted.controller.commands.command(commandId);
				if (registered !== undefined) {
					const state = mounted.controller.getState();
					const activeThread = state.workspace.activeThreadId
						? state.workspace.threads[state.workspace.activeThreadId]
						: undefined;
					const outcome = registered.run({
						inputFocus: false,
						composerFocus: false,
						composerEmpty: true,
						listFocus: false,
						dockFocus: false,
						overlayOpen: state.paletteState.open || state.history.settingsOpen,
						threadOpen: activeThread !== undefined,
						threadRunning: activeThread?.running ?? false,
						inspectorOpen: false,
						projectOpen: false,
						"surface.desktop": true,
						"surface.web": false,
						"class.compact": false,
					});
					if (Effect.isEffect(outcome)) {
						Effect.runFork(outcome.pipe(Effect.ignore));
					}
					return;
				}
				switch (commandId) {
					case "window.new":
						Effect.runFork(Effect.ignore(ipcBridge.invoke("hudson:window:open", "/needs-you")));
						return;
					case "palette.open":
						Effect.runFork(mounted.controller.openCommandPalette().pipe(Effect.ignore));
						return;
					case "settings.open":
						Effect.runFork(mounted.controller.openSettings("general").pipe(Effect.ignore));
						return;
					case "sidebar.toggle":
						Effect.runFork(
							mounted.controller
								.setSidebarOpen(!mounted.controller.getState().sidebarState.open)
								.pipe(Effect.ignore),
						);
						return;
				}
			};

			const handleAuthDeepLink = (raw: unknown): void => {
				if (typeof raw !== "string" || !URL.canParse(raw)) return;
				const parsed = new URL(raw);
				if (parsed.protocol !== "hudson:") return;
				const targetPath = `/${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
				if (
					/^\/(?:t\/thr_|p\/proj_|today$|chief$|settings(?:\/|$)|needs-you$|hosts$|projects$)/u.test(
						targetPath,
					)
				) {
					Effect.runFork(mounted.controller.navigate(targetPath).pipe(Effect.ignore));
				}
			};

			if (preload !== null) {
				yield* Stream.runForEach(ipcBridge.subscribe("hudson:window:fullscreen"), (msg) =>
					Effect.sync(() => {
						currentFullscreen = msg.payload === true;
						applyTitleBarInsetToDocument(
							ownerDoc,
							ipcBridge,
							os,
							mounted.controller.getState().sidebarState.open,
							currentFullscreen,
						);
					}),
				).pipe(Effect.ignore, Effect.forkIn(appScope));
				yield* Stream.runForEach(ipcBridge.subscribe("hudson:window:command"), (msg) =>
					Effect.sync(() => {
						if (typeof msg.payload === "string") runDesktopCommand(msg.payload);
					}),
				).pipe(Effect.ignore, Effect.forkIn(appScope));
				yield* Stream.runForEach(ipcBridge.subscribe("hudson:auth:link"), (msg) =>
					Effect.sync(() => {
						handleAuthDeepLink(msg.payload);
					}),
				).pipe(Effect.ignore, Effect.forkIn(appScope));
				Effect.runFork(ipcBridge.invoke("hudson:auth:subscribe").pipe(Effect.ignore));
				const menuCommands = [
					"app.palette",
					"app.settings",
					"sidebar.toggle",
					"thread.new",
					"chief.open",
				]
					.map((id) => mounted.controller.commands.command(id))
					.filter((cmd): cmd is NonNullable<typeof cmd> => cmd !== undefined)
					.map((cmd) => ({ id: cmd.id, label: cmd.title }));
				if (menuCommands.length > 0) {
					Effect.runFork(
						ipcBridge.invoke("hudson:window:commands", menuCommands).pipe(Effect.ignore),
					);
				}
			}

			let activeDirectoryPort: DesktopMessagePort | null = options.directoryPort ?? null;
			if (activeDirectoryPort === null && options.utilityConnector !== undefined) {
				const openedResult = yield* options.utilityConnector
					.openPort({ kind: "directory", key: `dir-${windowId}` })
					.pipe(Effect.result);
				if (openedResult._tag === "Success") {
					activeDirectoryPort = openedResult.success.rendererPort;
				}
			}

			const refreshThreadFromHead = (
				threadId: string,
				head: number,
				at?: number,
			): Effect.Effect<void> =>
				Effect.gen(function* () {
					const resolvedAt = at ?? (yield* Clock.currentTimeMillis);
					const event: DesktopDirectoryRestoreEvent = {
						kind: "restore",
						id: threadId,
						head,
						at: resolvedAt,
					};
					const restore = reconcileThreadSyncToHead(event);
					if (restore.needsWindowReload || options.onRestoreCatchUp !== undefined) {
						yield* runAsyncRestoreCatchUp(event, restore);
					} else {
						mounted.refresh();
					}
				});

			let detachDirectoryPort: (() => void) | null = null;
			if (activeDirectoryPort !== null) {
				detachDirectoryPort = attachRendererDirectoryPort(activeDirectoryPort, {
					onRestore: (event) => {
						Effect.runSync(
							multiWindow.broadcastDirectoryUpdate({
								threadId: event.id,
								head: event.head,
								restoreAt: event.at,
							}),
						);
					},
					onDirectoryPatch: (patch) => {
						applyDirectoryPatchToWorkspace(patch);
						mounted.refresh();
					},
					onStatus: () => {
						mounted.refresh();
					},
					onHubStatus: () => {
						mounted.refresh();
					},
				});
				activeDirectoryPort.postMessage({ kind: "seed", records: {} });
			}

			const colorSchemeQuery = win?.matchMedia?.("(prefers-color-scheme: dark)");
			const handleColorSchemeChange = () => {
				if (preferredTheme !== "system" || rendererDisposed) return;
				const resolvedTheme = resolveEffectiveTheme("system");
				ownerDoc.documentElement?.setAttribute("data-theme", resolvedTheme);
				applyingRemoteTheme = true;
				try {
					lastTheme = resolvedTheme;
					mounted.controller.updateWorkspace((prev) =>
						prev.settings.theme === resolvedTheme
							? prev
							: { ...prev, settings: { ...prev.settings, theme: resolvedTheme } },
					);
				} finally {
					applyingRemoteTheme = false;
				}
				mounted.refresh();
			};
			colorSchemeQuery?.addEventListener?.("change", handleColorSchemeChange);

			const handle: DesktopRendererHandle = {
				windowId,
				mounted,
				ipcBridge,
				multiWindow,
				directoryPort: activeDirectoryPort,
				bindThreadProjection: (threadId, projection) =>
					Effect.gen(function* () {
						liveProjections.set(threadId, projection);
						yield* mounted.controller.bindThreadProjection(threadId, projection);
					}),
				refreshThreadFromHead,
				whenRestoreSettled: () =>
					Effect.promise(async () => {
						while (pendingRestoreTasks.size > 0) {
							await Promise.all(Array.from(pendingRestoreTasks));
						}
					}),
				restoredEvents: () => Ref.get(restoredEventsRef),
				reconciledHeadForThread: (threadId) =>
					Ref.get(reconciledHeadsRef).pipe(Effect.map((m) => m.get(threadId))),
				dispatchOutboxIfLeader: (wire, dispatchOptions) =>
					multiWindow.dispatchOutboxIfLeader(wire, dispatchOptions),
				dispose: () =>
					Effect.gen(function* () {
						rendererDisposed = true;
						leaderActive = false;
						drainPending = false;
						yield* multiWindow.close();
						wakeAllOutboxWaiters();
						colorSchemeQuery?.removeEventListener?.("change", handleColorSchemeChange);
						unsubscribeController();
						detachDirectoryPort?.();
						detachDirectoryPort = null;
						activeDirectoryPort?.close();
						restoreEpochs.clear();
						if (activeDrainFiber !== null) {
							yield* Fiber.interrupt(activeDrainFiber);
							activeDrainFiber = null;
						}
						yield* Fiber.interruptAll(windowReloads.values());
						windowReloads.clear();
						liveProjections.clear();
						releaseRoom?.();
						yield* mounted.dispose();
						yield* Scope.close(appScope, Exit.void);
					}),
			};
			return handle;
		}).pipe(Effect.onError(() => Scope.close(appScope, Exit.void)));
	});
}
