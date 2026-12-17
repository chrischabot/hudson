import type { DurableOutboxService, OutboxWirePort } from "@hudson/client/outbox";
import type { AccountScopeKey } from "@hudson/client/persistence";
import type { DesktopDirectoryRestoreEvent } from "@hudson/platform/desktop-ipc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const DESKTOP_BROADCAST_CHANNEL_NAME = "hudson-desktop-bus" as const;

const DesktopThemeSyncSchema = Schema.Literals(["light", "dark", "system"]);
export type DesktopThemeSync = Schema.Schema.Type<typeof DesktopThemeSyncSchema>;

const DesktopBusMessageSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("leader.announced"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		epoch: Schema.Int,
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("leader.released"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		epoch: Schema.Int,
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("outbox.enqueued"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		requestId: Schema.String,
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("outbox.receipt"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		requestId: Schema.String,
		status: Schema.Literals(["applied", "rejected", "failed"]),
		createdThreadId: Schema.optionalKey(Schema.String),
		receipt: Schema.optionalKey(Schema.Unknown),
		reason: Schema.optionalKey(Schema.String),
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("directory.update"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		threadId: Schema.optionalKey(Schema.String),
		head: Schema.optionalKey(Schema.Int),
		restoreAt: Schema.optionalKey(Schema.Number),
		patch: Schema.optionalKey(Schema.Unknown),
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("theme.changed"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		theme: DesktopThemeSyncSchema,
		atMs: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("account.erase"),
		windowId: Schema.String,
		accountId: Schema.String,
		principalId: Schema.String,
		reason: Schema.optionalKey(Schema.String),
		atMs: Schema.Number,
	}),
]);
type DesktopBusMessage = Schema.Schema.Type<typeof DesktopBusMessageSchema>;

interface WebLockLease {
	readonly lockName: string;
	readonly ownerId: string;
	readonly epoch: number;
	readonly release: () => void;
}

export interface WebLockCoordinatorPort {
	readonly requestExclusive: (
		lockName: string,
		ownerId: string,
		onAcquired: (lease: WebLockLease) => void,
	) => () => void;
	readonly currentHolder: (lockName: string) => string | null;
}

interface PendingLockWaiter {
	readonly ownerId: string;
	readonly onAcquired: (lease: WebLockLease) => void;
	cancelled: boolean;
}

interface ActiveLockSlot {
	holder: { readonly ownerId: string; readonly epoch: number; released: boolean } | null;
	epochSeq: number;
	readonly queue: PendingLockWaiter[];
}

export function createInMemoryWebLockHub(): WebLockCoordinatorPort {
	const slots = new Map<string, ActiveLockSlot>();

	const getSlot = (lockName: string): ActiveLockSlot => {
		let slot = slots.get(lockName);
		if (slot === undefined) {
			slot = { holder: null, epochSeq: 0, queue: [] };
			slots.set(lockName, slot);
		}
		return slot;
	};

	const pump = (lockName: string, slot: ActiveLockSlot): void => {
		if (slot.holder !== null) return;
		while (slot.queue.length > 0) {
			const next = slot.queue.shift();
			if (next === undefined || next.cancelled) continue;
			slot.epochSeq += 1;
			const epoch = slot.epochSeq;
			const holder = { ownerId: next.ownerId, epoch, released: false };
			slot.holder = holder;
			const lease: WebLockLease = {
				lockName,
				ownerId: next.ownerId,
				epoch,
				release: () => {
					if (holder.released) return;
					holder.released = true;
					if (slot.holder === holder) {
						slot.holder = null;
						pump(lockName, slot);
					}
				},
			};
			next.onAcquired(lease);
			return;
		}
	};

	return {
		requestExclusive: (lockName, ownerId, onAcquired) => {
			const slot = getSlot(lockName);
			const waiter: PendingLockWaiter = { ownerId, onAcquired, cancelled: false };
			slot.queue.push(waiter);
			pump(lockName, slot);
			return () => {
				waiter.cancelled = true;
				if (slot.holder?.ownerId === ownerId) {
					slot.holder.released = true;
					slot.holder = null;
					pump(lockName, slot);
				}
			};
		},
		currentHolder: (lockName) => slots.get(lockName)?.holder?.ownerId ?? null,
	};
}

interface NavigatorLockLike {
	readonly request: (
		name: string,
		options: { readonly mode: "exclusive"; readonly signal?: AbortSignal },
		callback: (lock: unknown) => Promise<void>,
	) => Promise<void>;
}

function resolveDefaultWebLockCoordinator(): WebLockCoordinatorPort {
	const nav = (globalThis as { readonly navigator?: { readonly locks?: NavigatorLockLike } })
		.navigator;
	if (nav?.locks === undefined) {
		return createInMemoryWebLockHub();
	}
	const locks = nav.locks;
	const holders = new Map<string, string>();
	let epochSeq = 0;

	return {
		requestExclusive: (lockName, ownerId, onAcquired) => {
			const controller = new AbortController();
			let releaseDeferred: (() => void) | undefined;
			let active = true;
			void locks
				.request(
					lockName,
					{ mode: "exclusive", signal: controller.signal },
					() =>
						new Promise<void>((resolve) => {
							if (!active || controller.signal.aborted) {
								resolve();
								return;
							}
							epochSeq += 1;
							holders.set(lockName, ownerId);
							releaseDeferred = () => {
								if (holders.get(lockName) === ownerId) {
									holders.delete(lockName);
								}
								resolve();
							};
							onAcquired({
								lockName,
								ownerId,
								epoch: epochSeq,
								release: () => {
									active = false;
									releaseDeferred?.();
								},
							});
						}),
				)
				.catch(() => {});

			return () => {
				active = false;
				controller.abort();
				releaseDeferred?.();
			};
		},
		currentHolder: (lockName) => holders.get(lockName) ?? null,
	};
}

interface DesktopBroadcastPort {
	readonly postMessage: (message: unknown) => void;
	readonly onMessage: (listener: (message: unknown) => void) => () => void;
	readonly close: () => void;
}

export interface DesktopBroadcastHub {
	readonly connect: (channelName: string, participantId: string) => DesktopBroadcastPort;
}

export function createInMemoryBroadcastHub(): DesktopBroadcastHub {
	const channels = new Map<string, Map<string, Set<(message: unknown) => void>>>();

	return {
		connect: (channelName, participantId) => {
			let peers = channels.get(channelName);
			if (peers === undefined) {
				peers = new Map();
				channels.set(channelName, peers);
			}
			let listeners = peers.get(participantId);
			if (listeners === undefined) {
				listeners = new Set();
				peers.set(participantId, listeners);
			}
			let closed = false;

			return {
				postMessage: (message) => {
					if (closed) return;
					const currentPeers = channels.get(channelName);
					if (currentPeers === undefined) return;
					for (const [peerId, peerListeners] of currentPeers.entries()) {
						if (peerId === participantId) continue;
						for (const listener of peerListeners) {
							listener(message);
						}
					}
				},
				onMessage: (listener) => {
					if (!closed) listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				close: () => {
					if (closed) return;
					closed = true;
					listeners.clear();
					peers.delete(participantId);
				},
			};
		},
	};
}

function connectNativeBroadcastChannel(channelName: string): DesktopBroadcastPort | null {
	const ctor = (
		globalThis as {
			readonly BroadcastChannel?: new (
				name: string,
			) => {
				postMessage(data: unknown): void;
				addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
				removeEventListener(
					type: "message",
					listener: (ev: { readonly data: unknown }) => void,
				): void;
				close(): void;
			};
		}
	).BroadcastChannel;
	if (ctor === undefined) return null;
	const channel = new ctor(channelName);
	const wrapped = new Map<(message: unknown) => void, (ev: { readonly data: unknown }) => void>();
	return {
		postMessage: (message) => channel.postMessage(message),
		onMessage: (listener) => {
			const handler = (ev: { readonly data: unknown }) => listener(ev.data);
			wrapped.set(listener, handler);
			channel.addEventListener("message", handler);
			return () => {
				channel.removeEventListener("message", handler);
				wrapped.delete(listener);
			};
		},
		close: () => {
			for (const handler of wrapped.values()) {
				channel.removeEventListener("message", handler);
			}
			wrapped.clear();
			channel.close();
		},
	};
}

interface MultiWindowStateSnapshot {
	readonly windowId: string;
	readonly accountId: string;
	readonly principalId: string;
	readonly isLeader: boolean;
	readonly leaderWindowId: string | null;
	readonly leaderEpoch: number;
	readonly theme: DesktopThemeSync;
	readonly accountErased: boolean;
	readonly appliedRequestIds: readonly string[];
	readonly lastDirectoryHeadByThread: Readonly<Record<string, number>>;
}

export interface MultiWindowDispatchResult {
	readonly leader: boolean;
	readonly skipped: boolean;
	readonly dispatched: number;
	readonly applied: number;
	readonly uncertain: number;
	readonly blockedByHead: number;
	readonly restoredDrafts: number;
}

interface CreateDesktopMultiWindowOptions {
	readonly windowId: string;
	readonly scope: AccountScopeKey;
	readonly outbox: DurableOutboxService;
	readonly channelName?: string;
	readonly initialTheme?: DesktopThemeSync;
	readonly locks?: WebLockCoordinatorPort;
	readonly broadcastHub?: DesktopBroadcastHub;
	readonly onLeaderChange?: (isLeader: boolean, epoch: number) => void;
	readonly onOutboxEnqueued?: (
		message: Extract<DesktopBusMessage, { readonly kind: "outbox.enqueued" }>,
	) => void;
	readonly onReceiptBroadcast?: (
		message: Extract<DesktopBusMessage, { readonly kind: "outbox.receipt" }>,
	) => void;
	readonly onDirectoryRestore?: (event: DesktopDirectoryRestoreEvent) => void;
	readonly onDirectoryBroadcast?: (
		message: Extract<DesktopBusMessage, { readonly kind: "directory.update" }>,
	) => void;
	readonly onThemeBroadcast?: (theme: DesktopThemeSync) => void;
	readonly onAccountErase?: (reason?: string) => void;
}

export interface DesktopMultiWindowCoordinatorService {
	readonly windowId: string;
	readonly lockName: string;
	readonly channelName: string;
	readonly state: SubscriptionRef.SubscriptionRef<MultiWindowStateSnapshot>;
	readonly isLeader: () => Effect.Effect<boolean>;
	readonly fenceOutboxWire: (wire: OutboxWirePort) => OutboxWirePort;
	readonly dispatchOutboxIfLeader: (
		wire: OutboxWirePort,
		options?: { readonly leaseTtlMs?: number; readonly allowMailboxFallback?: boolean },
	) => Effect.Effect<MultiWindowDispatchResult, unknown>;
	readonly notifyOutboxEnqueued: (requestId: string) => Effect.Effect<void>;
	readonly broadcastDirectoryUpdate: (input: {
		readonly threadId?: string;
		readonly head?: number;
		readonly restoreAt?: number;
		readonly patch?: unknown;
	}) => Effect.Effect<void>;
	readonly broadcastThemeChange: (theme: DesktopThemeSync) => Effect.Effect<void>;
	readonly broadcastAccountErase: (reason?: string) => Effect.Effect<void>;
	readonly receivedMessages: () => Effect.Effect<readonly DesktopBusMessage[]>;
	readonly close: () => Effect.Effect<void>;
}

const decodeBusMessageSync = Schema.decodeUnknownSync(DesktopBusMessageSchema);

export function createDesktopMultiWindowCoordinator(
	options: CreateDesktopMultiWindowOptions,
): Effect.Effect<DesktopMultiWindowCoordinatorService> {
	return Effect.gen(function* () {
		const channelName = options.channelName ?? DESKTOP_BROADCAST_CHANNEL_NAME;
		const lockName = `hudson-outbox-leader:${options.scope.accountId}:${options.scope.principalId}`;
		const locks = options.locks ?? resolveDefaultWebLockCoordinator();
		const bus: DesktopBroadcastPort =
			options.broadcastHub !== undefined
				? options.broadcastHub.connect(channelName, options.windowId)
				: (connectNativeBroadcastChannel(channelName) ??
					createInMemoryBroadcastHub().connect(channelName, options.windowId));

		const appliedSet = new Set<string>();
		const directoryHeads = new Map<string, number>();
		const receivedRef = yield* Ref.make<readonly DesktopBusMessage[]>([]);
		const stateRef = yield* SubscriptionRef.make<MultiWindowStateSnapshot>({
			windowId: options.windowId,
			accountId: options.scope.accountId,
			principalId: options.scope.principalId,
			isLeader: false,
			leaderWindowId: null,
			leaderEpoch: 0,
			theme: options.initialTheme ?? "dark",
			accountErased: false,
			appliedRequestIds: [],
			lastDirectoryHeadByThread: {},
		});

		let activeLease: WebLockLease | null = null;
		let closed = false;
		let currentIsLeader = false;
		let currentEpoch = 0;
		let accountErased = false;
		const dispatchSem = Semaphore.makeUnsafe(1);
		const nowBoot = yield* Clock.currentTimeMillis;

		const publishBus = (message: DesktopBusMessage): void => {
			if (closed) return;
			bus.postMessage(message);
		};

		const syncState = (
			updater: (prev: MultiWindowStateSnapshot) => MultiWindowStateSnapshot,
		): void => {
			Effect.runSync(SubscriptionRef.update(stateRef, updater));
		};

		const directoryRestores = new Map<string, Set<string>>();
		const applyDirectoryUpdate = (
			message: Extract<DesktopBusMessage, { kind: "directory.update" }>,
		): boolean => {
			const { threadId, head, restoreAt } = message;
			if (threadId === undefined || head === undefined) return true;
			if (restoreAt !== undefined) {
				const identity = `${restoreAt}/${head}`;
				const seen = directoryRestores.get(threadId);
				if (seen?.has(identity)) return false;
				if (seen === undefined) directoryRestores.set(threadId, new Set([identity]));
				else seen.add(identity);
			}
			directoryHeads.set(threadId, head);
			syncState((prev) => ({
				...prev,
				lastDirectoryHeadByThread: Object.fromEntries(directoryHeads),
			}));
			if (restoreAt !== undefined) {
				options.onDirectoryRestore?.({ kind: "restore", id: threadId, head, at: restoreAt });
			}
			return true;
		};

		const cancelLockRequest = locks.requestExclusive(lockName, options.windowId, (lease) => {
			if (closed || accountErased) {
				lease.release();
				return;
			}
			// invariant(B5/BP05): only the exclusive Web Lock holder dispatches durable outbox writes so concurrent windows never double-send.
			activeLease = lease;
			currentIsLeader = true;
			currentEpoch = lease.epoch;
			syncState((prev) => ({
				...prev,
				isLeader: true,
				leaderWindowId: options.windowId,
				leaderEpoch: lease.epoch,
			}));
			options.onLeaderChange?.(true, lease.epoch);
			publishBus({
				kind: "leader.announced",
				windowId: options.windowId,
				accountId: options.scope.accountId,
				principalId: options.scope.principalId,
				epoch: lease.epoch,
				atMs: nowBoot,
			});
		});

		const unsubscribeBus = bus.onMessage((raw) => {
			if (closed) return;
			let message: DesktopBusMessage;
			try {
				message = decodeBusMessageSync(raw);
			} catch {
				return;
			}
			if (
				message.accountId !== options.scope.accountId ||
				message.principalId !== options.scope.principalId
			) {
				return;
			}
			Effect.runSync(Ref.update(receivedRef, (prev) => [...prev, message]));

			switch (message.kind) {
				case "leader.announced": {
					if (!currentIsLeader) {
						syncState((prev) => ({
							...prev,
							leaderWindowId: message.windowId,
							leaderEpoch: Math.max(prev.leaderEpoch, message.epoch),
						}));
					}
					return;
				}
				case "leader.released": {
					syncState((prev) => ({
						...prev,
						leaderWindowId: prev.leaderWindowId === message.windowId ? null : prev.leaderWindowId,
					}));
					return;
				}
				case "outbox.enqueued": {
					options.onOutboxEnqueued?.(message);
					return;
				}
				case "outbox.receipt": {
					if (message.status === "applied") appliedSet.add(message.requestId);
					syncState((prev) => ({
						...prev,
						appliedRequestIds: Array.from(appliedSet),
					}));
					void Effect.runPromise(
						options.outbox.observeReceipt({
							requestId: message.requestId,
							source: "channel",
							status: message.status,
							...(message.createdThreadId !== undefined
								? { createdThreadId: message.createdThreadId }
								: {}),
							...(message.receipt !== undefined ? { receipt: message.receipt } : {}),
							...(message.reason !== undefined ? { reason: message.reason } : {}),
						}),
					).catch(() => {});
					options.onReceiptBroadcast?.(message);
					return;
				}
				case "directory.update": {
					if (applyDirectoryUpdate(message)) {
						options.onDirectoryBroadcast?.(message);
					}
					return;
				}
				case "theme.changed": {
					syncState((prev) => ({
						...prev,
						theme: message.theme,
					}));
					options.onThemeBroadcast?.(message.theme);
					return;
				}
				case "account.erase": {
					accountErased = true;
					if (activeLease !== null) {
						activeLease.release();
						activeLease = null;
					}
					currentIsLeader = false;
					syncState((prev) => ({
						...prev,
						isLeader: false,
						leaderWindowId: null,
						accountErased: true,
					}));
					options.onAccountErase?.(message.reason);
					return;
				}
			}
		});

		const notifyOutboxEnqueued = (requestId: string): Effect.Effect<void> =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					Effect.sync(() => {
						publishBus({
							kind: "outbox.enqueued",
							windowId: options.windowId,
							accountId: options.scope.accountId,
							principalId: options.scope.principalId,
							requestId,
							atMs: now,
						});
					}),
				),
			);

		const fenceOutboxWire = (wire: OutboxWirePort): OutboxWirePort => ({
			accepts: (record) => {
				if (closed || accountErased) return false;
				if (currentIsLeader) return wire.accepts?.(record) ?? true;
				Effect.runFork(notifyOutboxEnqueued(record.requestId));
				return false;
			},
			send: (record) => {
				if (!currentIsLeader) return Effect.succeed({ kind: "unknown" as const });
				if (appliedSet.has(record.requestId)) return Effect.succeed({ kind: "applied" as const });
				return wire.send(record);
			},
			reconcile: (record) => {
				if (!currentIsLeader) return Effect.succeed({ kind: "unknown" as const });
				if (appliedSet.has(record.requestId)) return Effect.succeed({ kind: "applied" as const });
				return wire.reconcile(record);
			},
			onSettled: (requestId, outcome) =>
				Effect.gen(function* () {
					if (wire.onSettled) yield* wire.onSettled(requestId, outcome);
					if (closed || accountErased || appliedSet.has(requestId)) return;
					if (outcome.kind === "applied") {
						appliedSet.add(requestId);
						yield* SubscriptionRef.update(stateRef, (prev) => ({
							...prev,
							appliedRequestIds: Array.from(appliedSet),
						}));
					}
					publishBus({
						kind: "outbox.receipt",
						windowId: options.windowId,
						accountId: options.scope.accountId,
						principalId: options.scope.principalId,
						requestId,
						status: outcome.kind,
						...(outcome.kind === "rejected"
							? { reason: outcome.reason }
							: {
									...(outcome.createdThreadId !== undefined
										? { createdThreadId: outcome.createdThreadId }
										: {}),
									...(outcome.receipt !== undefined ? { receipt: outcome.receipt } : {}),
								}),
						atMs: yield* Clock.currentTimeMillis,
					});
				}),
			...(wire.putMailbox !== undefined ? { putMailbox: wire.putMailbox } : {}),
		});

		return {
			windowId: options.windowId,
			lockName,
			channelName,
			state: stateRef,

			isLeader: () => SubscriptionRef.get(stateRef).pipe(Effect.map((s) => s.isLeader)),

			fenceOutboxWire,

			dispatchOutboxIfLeader: (wire, dispatchOptions) =>
				dispatchSem.withPermits(1)(
					Effect.gen(function* () {
						const snap = yield* SubscriptionRef.get(stateRef);
						if (closed || accountErased || !snap.isLeader) {
							return {
								leader: false,
								skipped: true,
								dispatched: 0,
								applied: 0,
								uncertain: 0,
								blockedByHead: 0,
								restoredDrafts: 0,
							};
						}

						const fencedWire = fenceOutboxWire(wire);
						let totalDispatched = 0;
						let totalApplied = 0;
						let totalUncertain = 0;
						let lastBlockedByHead = 0;
						let totalRestoredDrafts = 0;

						for (let pass = 0; pass < 64; pass += 1) {
							const res = yield* options.outbox.dispatchOnce(
								options.windowId,
								fencedWire,
								dispatchOptions,
							);
							totalDispatched += res.dispatched;
							totalApplied += res.applied;
							totalUncertain += res.uncertain;
							lastBlockedByHead = res.blockedByHead;
							totalRestoredDrafts += res.restoredDrafts;
							if (res.dispatched === 0 || res.applied === 0) {
								break;
							}
						}

						return {
							leader: true,
							skipped: false,
							dispatched: totalDispatched,
							applied: totalApplied,
							uncertain: totalUncertain,
							blockedByHead: lastBlockedByHead,
							restoredDrafts: totalRestoredDrafts,
						};
					}),
				),

			notifyOutboxEnqueued,

			broadcastDirectoryUpdate: (input) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						Effect.sync(() => {
							const message = {
								...input,
								kind: "directory.update" as const,
								windowId: options.windowId,
								accountId: options.scope.accountId,
								principalId: options.scope.principalId,
								atMs: now,
							};
							if (applyDirectoryUpdate(message)) publishBus(message);
						}),
					),
				),

			broadcastThemeChange: (theme) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						Effect.gen(function* () {
							yield* SubscriptionRef.update(stateRef, (prev) => ({
								...prev,
								theme,
							}));
							publishBus({
								kind: "theme.changed",
								windowId: options.windowId,
								accountId: options.scope.accountId,
								principalId: options.scope.principalId,
								theme,
								atMs: now,
							});
						}),
					),
				),

			broadcastAccountErase: (reason) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						Effect.gen(function* () {
							accountErased = true;
							publishBus({
								kind: "account.erase",
								windowId: options.windowId,
								accountId: options.scope.accountId,
								principalId: options.scope.principalId,
								...(reason !== undefined ? { reason } : {}),
								atMs: now,
							});
							if (activeLease !== null) {
								const lease = activeLease;
								activeLease = null;
								currentIsLeader = false;
								lease.release();
							}
							yield* SubscriptionRef.update(stateRef, (prev) => ({
								...prev,
								isLeader: false,
								leaderWindowId: null,
								accountErased: true,
							}));
							options.onAccountErase?.(reason);
						}),
					),
				),

			receivedMessages: () => Ref.get(receivedRef),

			close: () =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						Effect.gen(function* () {
							if (closed) return;
							const wasLeader = currentIsLeader;
							const releasedEpoch = currentEpoch;
							if (wasLeader) {
								publishBus({
									kind: "leader.released",
									windowId: options.windowId,
									accountId: options.scope.accountId,
									principalId: options.scope.principalId,
									epoch: releasedEpoch,
									atMs: now,
								});
							}
							closed = true;
							currentIsLeader = false;
							unsubscribeBus();
							bus.close();
							if (activeLease !== null) {
								const lease = activeLease;
								activeLease = null;
								lease.release();
							} else {
								cancelLockRequest();
							}
							yield* SubscriptionRef.update(stateRef, (prev) => ({
								...prev,
								isLeader: false,
								leaderWindowId:
									prev.leaderWindowId === options.windowId ? null : prev.leaderWindowId,
							}));
						}),
					),
				),
		};
	});
}
