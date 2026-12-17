import type { DirectoryPatch, HostRecord } from "@hudson/client/directory";
import {
	type DesktopConnectorPortKind,
	DesktopConnectorPortKindSchema,
	type DesktopDirectoryPortInboundKind,
	DesktopDirectoryPortInboundKindSchema,
	type DesktopDirectoryPortOutboundKind,
	DesktopDirectoryPortOutboundKindSchema,
	type DesktopDirectoryRestoreEvent,
	DesktopDirectoryRestoreEventSchema,
	type DesktopUtilityMainToUtilityKind,
	type DesktopUtilityToMainKind,
} from "@hudson/platform/desktop-ipc";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

interface DaemonSidecarTurn {
	readonly threadId: string;
	readonly turnId: string;
	readonly head: number;
	readonly status: "running" | "completed" | "interrupted";
	readonly updatedAtMs: number;
}

interface QueuedDaemonTurn {
	readonly threadId: string;
	readonly requestId: string;
	readonly prompt: string;
	readonly queuedAtMs: number;
}

export interface DaemonSidecarSnapshot {
	readonly status: "stopped" | "running" | "detached";
	readonly running: boolean;
	readonly pid: number | null;
	readonly instanceId: string;
	readonly hostId: string;
	readonly socketPath: string | null;
	readonly version: string;
	readonly detachedOnQuit: boolean;
	readonly guiAttachedCount: number;
	readonly activeTurns: readonly DaemonSidecarTurn[];
	readonly queuedTurns: readonly QueuedDaemonTurn[];
}

export interface DaemonSidecarReattachResult {
	readonly survivedQuit: boolean;
	readonly pid: number;
	readonly instanceId: string;
	readonly hostId: string;
	readonly restoreEvents: readonly DesktopDirectoryRestoreEvent[];
	readonly activeTurns: readonly DaemonSidecarTurn[];
	readonly queuedTurns: readonly QueuedDaemonTurn[];
}

interface DaemonSpawnedProcess {
	readonly pid: number;
	readonly socketPath: string | null;
	readonly stop?: () => Effect.Effect<void, PlatformError>;
	readonly isAlive?: () => Effect.Effect<boolean>;
}

interface DaemonSocketConnection {
	readonly pid: number;
	readonly socketPath: string;
	readonly instanceId?: string;
	readonly close?: () => Effect.Effect<void>;
	readonly stop?: () => Effect.Effect<void, PlatformError>;
	readonly isAlive?: () => Effect.Effect<boolean>;
}

export interface DaemonSidecarProcessPort {
	readonly ensureRunning: () => Effect.Effect<DaemonSidecarSnapshot, PlatformError>;
	readonly snapshot: () => Effect.Effect<DaemonSidecarSnapshot>;
	readonly startTurn: (input: {
		readonly threadId: string;
		readonly turnId: string;
		readonly initialHead?: number;
	}) => Effect.Effect<DaemonSidecarTurn, PlatformError>;
	readonly advanceTurnHead: (
		threadId: string,
		nextHead: number,
	) => Effect.Effect<DaemonSidecarTurn, PlatformError>;
	readonly enqueueTurn: (input: {
		readonly threadId: string;
		readonly requestId: string;
		readonly prompt: string;
	}) => Effect.Effect<QueuedDaemonTurn, PlatformError>;
	readonly detachGuiClient: () => Effect.Effect<DaemonSidecarSnapshot>;
	readonly reattachGuiClient: () => Effect.Effect<DaemonSidecarReattachResult, PlatformError>;
	readonly stopExplicitly: () => Effect.Effect<DaemonSidecarSnapshot>;
}

export interface CreateDaemonSidecarOptions {
	readonly hostId: string;
	readonly instanceId?: string;
	readonly binaryPath?: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly socketPath?: string;
	readonly pidFilePath?: string;
	readonly version?: string;
	readonly spawnDaemon?: (config: {
		readonly hostId: string;
		readonly instanceId: string;
		readonly socketPath: string | null;
		readonly binaryPath?: string;
		readonly args?: readonly string[];
		readonly version: string;
	}) => Effect.Effect<DaemonSpawnedProcess, PlatformError>;
	readonly connectSocket?: (config: {
		readonly hostId: string;
		readonly instanceId: string;
		readonly socketPath: string;
	}) => Effect.Effect<DaemonSocketConnection, PlatformError>;
}

interface BuiltinProcessLike {
	readonly getBuiltinModule?: (name: string) => unknown;
	readonly kill?: (pid: number, signal?: number | string) => boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

interface NodeNetSocketLike {
	readonly once: (event: string, listener: (...args: readonly unknown[]) => void) => void;
	readonly end: () => void;
	readonly destroy: () => void;
}

interface NodeNetModuleLike {
	readonly createConnection: (options: { readonly path: string }) => NodeNetSocketLike;
}

interface NodeChildProcessLike {
	readonly pid?: number;
	readonly once: (event: string, listener: (...args: readonly unknown[]) => void) => void;
	readonly unref?: () => void;
	readonly kill?: (signal?: string | number) => boolean;
}

interface NodeChildProcessModuleLike {
	readonly spawn: (
		command: string,
		args: readonly string[],
		options: {
			readonly detached: boolean;
			readonly stdio: "ignore";
			readonly env?: Readonly<Record<string, string | undefined>>;
		},
	) => NodeChildProcessLike;
}

interface NodeFsModuleLike {
	readonly readFileSync: (path: string, encoding: "utf8") => string;
}

function readRuntimeProcess(): BuiltinProcessLike | null {
	const maybeProcess = (globalThis as { readonly process?: unknown }).process;
	if (typeof maybeProcess !== "object" || maybeProcess === null) {
		return null;
	}
	return maybeProcess as BuiltinProcessLike;
}

function getRuntimeBuiltin<T>(name: string): T | null {
	const proc = readRuntimeProcess();
	if (proc === null || typeof proc.getBuiltinModule !== "function") {
		return null;
	}
	const loaded = proc.getBuiltinModule(name);
	return typeof loaded === "object" && loaded !== null ? (loaded as T) : null;
}

function isLocalProcessAlive(pid: number): boolean {
	const proc = readRuntimeProcess();
	if (proc === null || typeof proc.kill !== "function") {
		return false;
	}
	try {
		proc.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function stopLocalProcess(pid: number): void {
	const proc = readRuntimeProcess();
	if (proc === null || typeof proc.kill !== "function") {
		return;
	}
	try {
		proc.kill(pid, "SIGTERM");
	} catch {}
}

function readPidFromFile(pidFilePath: string): number | null {
	const fsMod = getRuntimeBuiltin<NodeFsModuleLike>("node:fs");
	if (fsMod === null) {
		return null;
	}
	try {
		const raw = fsMod.readFileSync(pidFilePath, "utf8").trim();
		const parsed = Number.parseInt(raw, 10);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
	} catch {
		return null;
	}
}

function connectLocalUnixSocket(
	socketPath: string,
	pidFilePath?: string,
): Effect.Effect<DaemonSocketConnection, PlatformError> {
	return Effect.gen(function* () {
		const netMod = getRuntimeBuiltin<NodeNetModuleLike>("node:net");
		if (netMod === null) {
			return yield* Effect.fail(
				makePlatformError(
					"unavailable",
					"Local Unix domain socket transport is unavailable in this runtime.",
				),
			);
		}
		yield* Effect.callback<void, PlatformError>((resume) => {
			let settled = false;
			const socket = netMod.createConnection({ path: socketPath });
			socket.once("connect", () => {
				if (settled) return;
				settled = true;
				socket.end();
				socket.destroy();
				resume(Effect.void);
			});
			socket.once("error", (cause) => {
				if (settled) return;
				settled = true;
				socket.destroy();
				resume(
					Effect.fail(
						makePlatformError(
							"unavailable",
							`Local Hudson daemon socket is not reachable at ${socketPath}.`,
							{ detail: String(cause) },
						),
					),
				);
			});
			return Effect.sync(() => {
				if (!settled) {
					settled = true;
					socket.destroy();
				}
			});
		});

		const candidatePidPath = pidFilePath ?? `${socketPath}.pid`;
		const pid = readPidFromFile(candidatePidPath);
		if (pid === null || !isLocalProcessAlive(pid)) {
			return yield* Effect.fail(
				makePlatformError(
					"unavailable",
					`Local Hudson daemon socket at ${socketPath} has no verified live PID in ${candidatePidPath}.`,
				),
			);
		}
		return {
			pid,
			socketPath,
			isAlive: () => Effect.sync(() => isLocalProcessAlive(pid)),
			stop: () =>
				Effect.sync(() => {
					stopLocalProcess(pid);
				}),
		};
	});
}

function spawnLocalDaemonBinary(config: {
	readonly binaryPath: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly socketPath: string | null;
}): Effect.Effect<DaemonSpawnedProcess, PlatformError> {
	return Effect.gen(function* () {
		const cpMod = getRuntimeBuiltin<NodeChildProcessModuleLike>("node:child_process");
		if (cpMod === null) {
			return yield* Effect.fail(
				makePlatformError(
					"unavailable",
					"Local daemon process spawning is unavailable in this runtime.",
				),
			);
		}
		const proc = readRuntimeProcess();
		const mergedEnv =
			config.env !== undefined ? { ...(proc?.env ?? {}), ...config.env } : proc?.env;

		return yield* Effect.callback<DaemonSpawnedProcess, PlatformError>((resume) => {
			let settled = false;
			let child: NodeChildProcessLike;
			try {
				child = cpMod.spawn(config.binaryPath, [...(config.args ?? [])], {
					detached: true,
					stdio: "ignore",
					...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
				});
			} catch (cause) {
				resume(
					Effect.fail(
						makePlatformError(
							"unavailable",
							`Failed to spawn local Hudson daemon binary "${config.binaryPath}".`,
							{ detail: String(cause) },
						),
					),
				);
				return;
			}
			child.once("spawn", () => {
				if (settled) return;
				settled = true;
				const pid = child.pid;
				if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
					resume(
						Effect.fail(
							makePlatformError(
								"unavailable",
								`Spawned daemon binary "${config.binaryPath}" did not yield a valid OS PID.`,
							),
						),
					);
					return;
				}
				child.unref?.();
				resume(
					Effect.succeed({
						pid,
						socketPath: config.socketPath,
						isAlive: () => Effect.sync(() => isLocalProcessAlive(pid)),
						stop: () =>
							Effect.sync(() => {
								stopLocalProcess(pid);
							}),
					}),
				);
			});
			child.once("error", (cause) => {
				if (settled) return;
				settled = true;
				resume(
					Effect.fail(
						makePlatformError(
							"unavailable",
							`Failed to spawn local Hudson daemon binary "${config.binaryPath}".`,
							{ detail: String(cause) },
						),
					),
				);
			});
			return Effect.sync(() => {
				if (!settled) {
					settled = true;
					child.kill?.("SIGTERM");
				}
			});
		});
	});
}

function validateLivePid(pid: number): Effect.Effect<number, PlatformError> {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return Effect.fail(
			makePlatformError(
				"bridge_failed",
				`Daemon sidecar launcher returned invalid PID ${String(pid)}.`,
			),
		);
	}
	return Effect.succeed(pid);
}

export function createDaemonSidecarManager(
	options: CreateDaemonSidecarOptions,
): Effect.Effect<DaemonSidecarProcessPort> {
	return Effect.gen(function* () {
		const hostId = options.hostId;
		const instanceId = options.instanceId ?? `dmn_${hostId}`;
		const configuredSocketPath = options.socketPath ?? null;
		const version = options.version ?? "1.0.0";

		interface ActiveDaemonHandle {
			readonly close?: () => Effect.Effect<void>;
			readonly stop?: () => Effect.Effect<void, PlatformError>;
			readonly isAlive?: () => Effect.Effect<boolean>;
		}

		interface InternalSidecarState {
			readonly status: "stopped" | "running" | "detached";
			readonly pid: number | null;
			readonly socketPath: string | null;
			readonly instanceId: string;
			readonly detachedOnQuit: boolean;
			readonly guiAttachedCount: number;
			readonly activeTurns: ReadonlyMap<string, DaemonSidecarTurn>;
			readonly queuedTurns: readonly QueuedDaemonTurn[];
			readonly lastDeliveredHeads: ReadonlyMap<string, number>;
			readonly handle: ActiveDaemonHandle | null;
		}

		const stateRef = yield* Ref.make<InternalSidecarState>({
			status: "stopped",
			pid: null,
			socketPath: null,
			instanceId,
			detachedOnQuit: false,
			guiAttachedCount: 0,
			activeTurns: new Map(),
			queuedTurns: [],
			lastDeliveredHeads: new Map(),
			handle: null,
		});

		const toSnapshot = (s: InternalSidecarState): DaemonSidecarSnapshot => ({
			status: s.status,
			running: s.status !== "stopped" && s.pid !== null,
			pid: s.pid,
			instanceId: s.instanceId,
			hostId,
			socketPath: s.socketPath,
			version,
			detachedOnQuit: s.detachedOnQuit,
			guiAttachedCount: s.guiAttachedCount,
			activeTurns: Array.from(s.activeTurns.values()),
			queuedTurns: s.queuedTurns,
		});

		const hasSpawner = options.spawnDaemon !== undefined || options.binaryPath !== undefined;
		const hasConnector = options.connectSocket !== undefined || configuredSocketPath !== null;

		const attemptConnect = (): Effect.Effect<DaemonSocketConnection, PlatformError> => {
			if (options.connectSocket !== undefined) {
				if (configuredSocketPath === null) {
					return Effect.fail(
						makePlatformError(
							"unavailable",
							"Cannot connect to local Hudson daemon socket without a configured socketPath.",
						),
					);
				}
				return options.connectSocket({
					hostId,
					instanceId,
					socketPath: configuredSocketPath,
				});
			}
			if (configuredSocketPath !== null) {
				return connectLocalUnixSocket(configuredSocketPath, options.pidFilePath);
			}
			return Effect.fail(
				makePlatformError("unavailable", "No local Hudson daemon process or socket is configured."),
			);
		};

		const attemptSpawn = (): Effect.Effect<DaemonSpawnedProcess, PlatformError> => {
			if (options.spawnDaemon !== undefined) {
				return options.spawnDaemon({
					hostId,
					instanceId,
					socketPath: configuredSocketPath,
					...(options.binaryPath !== undefined ? { binaryPath: options.binaryPath } : {}),
					...(options.args !== undefined ? { args: options.args } : {}),
					version,
				});
			}
			if (options.binaryPath !== undefined) {
				return spawnLocalDaemonBinary({
					binaryPath: options.binaryPath,
					...(options.args !== undefined ? { args: options.args } : {}),
					...(options.env !== undefined ? { env: options.env } : {}),
					socketPath: configuredSocketPath,
				});
			}
			return Effect.fail(
				makePlatformError("unavailable", "No local Hudson daemon process or socket is configured."),
			);
		};

		return {
			ensureRunning: () =>
				Effect.gen(function* () {
					const current = yield* Ref.get(stateRef);
					if (current.status !== "stopped" && current.pid !== null) {
						const alive =
							current.handle?.isAlive !== undefined ? yield* current.handle.isAlive() : true;
						if (alive) {
							const next: InternalSidecarState = {
								...current,
								status: "running",
								detachedOnQuit: false,
								guiAttachedCount: Math.max(1, current.guiAttachedCount),
							};
							yield* Ref.set(stateRef, next);
							return toSnapshot(next);
						}
						yield* Ref.set(stateRef, {
							...current,
							status: "stopped",
							pid: null,
							socketPath: null,
							detachedOnQuit: false,
							guiAttachedCount: 0,
							handle: null,
						});
					}

					if (!hasSpawner && !hasConnector) {
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"No local Hudson daemon process or socket is configured.",
							),
						);
					}

					let nextPid: number;
					let nextSocketPath: string | null = configuredSocketPath;
					let nextInstanceId = instanceId;
					let nextHandle: ActiveDaemonHandle;

					if (hasConnector) {
						const connectResult = yield* attemptConnect().pipe(Effect.result);
						if (connectResult._tag === "Success") {
							nextPid = yield* validateLivePid(connectResult.success.pid);
							nextSocketPath = connectResult.success.socketPath;
							nextInstanceId = connectResult.success.instanceId ?? instanceId;
							nextHandle = {
								...(connectResult.success.close !== undefined
									? { close: connectResult.success.close }
									: {}),
								...(connectResult.success.stop !== undefined
									? { stop: connectResult.success.stop }
									: {}),
								...(connectResult.success.isAlive !== undefined
									? { isAlive: connectResult.success.isAlive }
									: {}),
							};
						} else if (hasSpawner) {
							const spawned = yield* attemptSpawn();
							nextPid = yield* validateLivePid(spawned.pid);
							nextSocketPath = spawned.socketPath ?? configuredSocketPath;
							nextHandle = {
								...(spawned.stop !== undefined ? { stop: spawned.stop } : {}),
								...(spawned.isAlive !== undefined ? { isAlive: spawned.isAlive } : {}),
							};
						} else {
							return yield* Effect.fail(connectResult.failure);
						}
					} else {
						const spawned = yield* attemptSpawn();
						nextPid = yield* validateLivePid(spawned.pid);
						nextSocketPath = spawned.socketPath ?? configuredSocketPath;
						nextHandle = {
							...(spawned.stop !== undefined ? { stop: spawned.stop } : {}),
							...(spawned.isAlive !== undefined ? { isAlive: spawned.isAlive } : {}),
						};
					}

					const updated = yield* Ref.modify(stateRef, (s) => {
						const next: InternalSidecarState = {
							...s,
							status: "running",
							pid: nextPid,
							socketPath: nextSocketPath,
							instanceId: nextInstanceId,
							detachedOnQuit: false,
							guiAttachedCount: Math.max(1, s.guiAttachedCount),
							handle: nextHandle,
						};
						return [toSnapshot(next), next] as const;
					});
					return updated;
				}),

			snapshot: () => Ref.get(stateRef).pipe(Effect.map(toSnapshot)),

			startTurn: (input) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const current = yield* Ref.get(stateRef);
					if (current.status === "stopped" || current.pid === null) {
						return yield* Effect.fail(
							makePlatformError("unavailable", "Daemon sidecar is not running."),
						);
					}
					const head = input.initialHead ?? 1;
					const turn: DaemonSidecarTurn = {
						threadId: input.threadId,
						turnId: input.turnId,
						head,
						status: "running",
						updatedAtMs: now,
					};
					yield* Ref.update(stateRef, (s) => {
						const nextTurns = new Map(s.activeTurns);
						nextTurns.set(input.threadId, turn);
						const nextDelivered = new Map(s.lastDeliveredHeads);
						if (!nextDelivered.has(input.threadId)) {
							nextDelivered.set(input.threadId, head);
						}
						return { ...s, activeTurns: nextTurns, lastDeliveredHeads: nextDelivered };
					});
					return turn;
				}),

			advanceTurnHead: (threadId, nextHead) =>
				Effect.gen(function* () {
					if (!Number.isSafeInteger(nextHead) || nextHead < 0) {
						return yield* Effect.fail(
							makePlatformError(
								"bridge_failed",
								`Turn head must be a non-negative integer; received ${String(nextHead)}.`,
							),
						);
					}
					const now = yield* Clock.currentTimeMillis;
					const current = yield* Ref.get(stateRef);
					const existing = current.activeTurns.get(threadId);
					if (existing === undefined) {
						return yield* Effect.fail(
							makePlatformError("unavailable", `No active daemon turn for thread ${threadId}.`),
						);
					}
					const updated: DaemonSidecarTurn = {
						...existing,
						head: nextHead,
						updatedAtMs: now,
					};
					yield* Ref.update(stateRef, (s) => {
						const nextTurns = new Map(s.activeTurns);
						nextTurns.set(threadId, updated);
						return { ...s, activeTurns: nextTurns };
					});
					return updated;
				}),

			enqueueTurn: (input) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const current = yield* Ref.get(stateRef);
					if (current.status === "stopped" || current.pid === null) {
						return yield* Effect.fail(
							makePlatformError("unavailable", "Daemon sidecar is not running."),
						);
					}
					const item: QueuedDaemonTurn = {
						threadId: input.threadId,
						requestId: input.requestId,
						prompt: input.prompt,
						queuedAtMs: now,
					};
					yield* Ref.update(stateRef, (s) => ({
						...s,
						queuedTurns: [...s.queuedTurns, item],
					}));
					return item;
				}),

			detachGuiClient: () =>
				// invariant(BP06/Ring6A): Electron GUI quit detaches client links while keeping the Bun daemon sidecar process and active/queued turns alive.
				Ref.modify(stateRef, (s) => {
					if (s.status === "stopped" || s.pid === null) {
						return [toSnapshot(s), s] as const;
					}
					const nextCount = Math.max(0, s.guiAttachedCount - 1);
					const next: InternalSidecarState = {
						...s,
						status: nextCount === 0 ? "detached" : "running",
						detachedOnQuit: nextCount === 0,
						guiAttachedCount: nextCount,
					};
					return [toSnapshot(next), next] as const;
				}),

			reattachGuiClient: () =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const current = yield* Ref.get(stateRef);
					if (current.status === "stopped" || current.pid === null) {
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"No surviving daemon sidecar available for reattach.",
							),
						);
					}
					if (current.handle?.isAlive !== undefined) {
						const alive = yield* current.handle.isAlive();
						if (!alive) {
							yield* Ref.set(stateRef, {
								...current,
								status: "stopped",
								pid: null,
								socketPath: null,
								detachedOnQuit: false,
								guiAttachedCount: 0,
								handle: null,
							});
							return yield* Effect.fail(
								makePlatformError(
									"unavailable",
									"Daemon sidecar process exited before GUI reattach.",
								),
							);
						}
					}
					const survivedQuit = current.detachedOnQuit || current.status === "detached";
					const restoreEvents: DesktopDirectoryRestoreEvent[] = [];
					const nextDelivered = new Map(current.lastDeliveredHeads);
					for (const turn of current.activeTurns.values()) {
						const prevHead = current.lastDeliveredHeads.get(turn.threadId) ?? 0;
						if (turn.head >= prevHead) {
							restoreEvents.push({
								kind: "restore",
								id: turn.threadId,
								head: turn.head,
								at: turn.updatedAtMs || now,
							});
							nextDelivered.set(turn.threadId, turn.head);
						}
					}
					yield* Ref.set(stateRef, {
						...current,
						status: "running",
						detachedOnQuit: false,
						guiAttachedCount: current.guiAttachedCount + 1,
						lastDeliveredHeads: nextDelivered,
					});
					return {
						survivedQuit,
						pid: current.pid,
						instanceId: current.instanceId,
						hostId,
						restoreEvents,
						activeTurns: Array.from(current.activeTurns.values()),
						queuedTurns: current.queuedTurns,
					};
				}),

			stopExplicitly: () =>
				Effect.gen(function* () {
					const current = yield* Ref.get(stateRef);
					if (current.handle?.stop !== undefined) {
						yield* current.handle.stop().pipe(Effect.ignore);
					} else if (current.handle?.close !== undefined) {
						yield* current.handle.close().pipe(Effect.ignore);
					}
					return yield* Ref.modify(stateRef, (s) => {
						const next: InternalSidecarState = {
							...s,
							status: "stopped",
							pid: null,
							socketPath: null,
							detachedOnQuit: false,
							guiAttachedCount: 0,
							activeTurns: new Map(),
							queuedTurns: [],
							lastDeliveredHeads: new Map(),
							handle: null,
						};
						return [toSnapshot(next), next] as const;
					});
				}),
		};
	});
}

export interface DesktopMessagePort {
	readonly id: string;
	readonly postMessage: (data: unknown) => void;
	readonly onMessage: (listener: (data: unknown) => void) => () => void;
	readonly onClose: (listener: () => void) => () => void;
	readonly close: () => void;
	readonly isClosed: () => boolean;
}

interface DesktopMessagePortPair {
	readonly utilityPort: DesktopMessagePort;
	readonly rendererPort: DesktopMessagePort;
}

let nextPortPairSeq = 0;

export function createDesktopMessagePortPair(label = "port"): DesktopMessagePortPair {
	nextPortPairSeq += 1;
	const pairId = `${label}-${nextPortPairSeq}`;
	let closed = false;
	const utilityListeners = new Set<(data: unknown) => void>();
	const rendererListeners = new Set<(data: unknown) => void>();
	const utilityCloseListeners = new Set<() => void>();
	const rendererCloseListeners = new Set<() => void>();

	const closeBoth = () => {
		if (closed) return;
		closed = true;
		for (const listener of utilityCloseListeners) listener();
		for (const listener of rendererCloseListeners) listener();
		utilityListeners.clear();
		rendererListeners.clear();
		utilityCloseListeners.clear();
		rendererCloseListeners.clear();
	};

	const utilityPort: DesktopMessagePort = {
		id: `${pairId}:utility`,
		postMessage: (data) => {
			if (closed) return;
			for (const listener of rendererListeners) listener(data);
		},
		onMessage: (listener) => {
			if (!closed) utilityListeners.add(listener);
			return () => {
				utilityListeners.delete(listener);
			};
		},
		onClose: (listener) => {
			if (closed) {
				listener();
				return () => {};
			}
			utilityCloseListeners.add(listener);
			return () => {
				utilityCloseListeners.delete(listener);
			};
		},
		close: closeBoth,
		isClosed: () => closed,
	};

	const rendererPort: DesktopMessagePort = {
		id: `${pairId}:renderer`,
		postMessage: (data) => {
			if (closed) return;
			for (const listener of utilityListeners) listener(data);
		},
		onMessage: (listener) => {
			if (!closed) rendererListeners.add(listener);
			return () => {
				rendererListeners.delete(listener);
			};
		},
		onClose: (listener) => {
			if (closed) {
				listener();
				return () => {};
			}
			rendererCloseListeners.add(listener);
			return () => {
				rendererCloseListeners.delete(listener);
			};
		},
		close: closeBoth,
		isClosed: () => closed,
	};

	return { utilityPort, rendererPort };
}

type DesktopDirectoryOutboundMessage =
	| { readonly kind: "directory"; readonly patch: DirectoryPatch }
	| { readonly kind: "status"; readonly id: string; readonly status: unknown }
	| { readonly kind: "hub-status"; readonly status: unknown }
	| { readonly kind: "membership-fork"; readonly message: string }
	| { readonly kind: "membership-admission"; readonly notice: unknown }
	| { readonly kind: "toast"; readonly notice: unknown }
	| { readonly kind: "withdraw-toast"; readonly id: string }
	| { readonly kind: "notification-error"; readonly error?: string }
	| DesktopDirectoryRestoreEvent;

interface RendererDirectoryPortCallbacks {
	readonly onDirectoryPatch?: (patch: DirectoryPatch) => void;
	readonly onStatus?: (id: string, status: unknown) => void;
	readonly onHubStatus?: (status: unknown) => void;
	readonly onMembershipFork?: (message: string) => void;
	readonly onMembershipAdmission?: (notice: unknown) => void;
	readonly onToast?: (notice: unknown) => void;
	readonly onWithdrawToast?: (id: string) => void;
	readonly onNotificationError?: (error?: string) => void;
	readonly onRestore: (event: DesktopDirectoryRestoreEvent) => void;
	readonly onMalformedMessage?: (error: PlatformError, raw: unknown) => void;
}

const decodeRestoreEventEffect = Schema.decodeUnknownEffect(DesktopDirectoryRestoreEventSchema);
const decodeOutboundKindSync = Schema.decodeUnknownSync(DesktopDirectoryPortOutboundKindSchema);
const decodeInboundKindSync = Schema.decodeUnknownSync(DesktopDirectoryPortInboundKindSchema);
const decodePortKindEffect = Schema.decodeUnknownEffect(DesktopConnectorPortKindSchema);

export function decodeDirectoryRestoreEvent(
	raw: unknown,
): Effect.Effect<DesktopDirectoryRestoreEvent, PlatformError> {
	return decodeRestoreEventEffect(raw).pipe(
		Effect.mapError((cause) =>
			makePlatformError(
				"bridge_failed",
				"Invalid DesktopDirectoryRestoreEvent payload; expected { kind: 'restore', id, head: NonNegativeInt, at }.",
				{ channel: "hudson:connector:port", detail: String(cause) },
			),
		),
	);
}

export function attachRendererDirectoryPort(
	rendererPort: DesktopMessagePort,
	callbacks: RendererDirectoryPortCallbacks,
): () => void {
	const unsubscribe = rendererPort.onMessage((raw) => {
		if (raw === null || typeof raw !== "object" || !("kind" in raw)) {
			return;
		}
		const rawKind = (raw as { readonly kind: unknown }).kind;
		let kind: DesktopDirectoryPortOutboundKind;
		try {
			kind = decodeOutboundKindSync(rawKind);
		} catch (cause) {
			callbacks.onMalformedMessage?.(
				makePlatformError(
					"bridge_failed",
					`Unknown desktop directory port message kind: ${String(rawKind)}`,
					{ channel: "hudson:connector:port", detail: String(cause) },
				),
				raw,
			);
			return;
		}

		switch (kind) {
			case "restore": {
				// invariant(G-07/BP06): wire the restore event branch explicitly through DesktopDirectoryRestoreEventSchema so directory/thread catch-up never drops.
				try {
					const decoded = Schema.decodeUnknownSync(DesktopDirectoryRestoreEventSchema)(raw);
					callbacks.onRestore(decoded);
				} catch (cause) {
					callbacks.onMalformedMessage?.(
						makePlatformError(
							"bridge_failed",
							"Malformed desktop directory restore event rejected.",
							{ channel: "hudson:connector:port", detail: String(cause) },
						),
						raw,
					);
				}
				return;
			}
			case "directory": {
				const msg = raw as { readonly patch?: DirectoryPatch };
				if (msg.patch !== undefined) {
					callbacks.onDirectoryPatch?.(msg.patch);
				}
				return;
			}
			case "status": {
				const msg = raw as { readonly id?: string; readonly status?: unknown };
				if (typeof msg.id === "string") {
					callbacks.onStatus?.(msg.id, msg.status);
				}
				return;
			}
			case "hub-status": {
				const msg = raw as { readonly status?: unknown };
				callbacks.onHubStatus?.(msg.status);
				return;
			}
			case "membership-fork": {
				const msg = raw as { readonly message?: string };
				callbacks.onMembershipFork?.(msg.message ?? "Membership fork detected.");
				return;
			}
			case "membership-admission": {
				const msg = raw as { readonly notice?: unknown };
				callbacks.onMembershipAdmission?.(msg.notice);
				return;
			}
			case "toast": {
				const msg = raw as { readonly notice?: unknown };
				callbacks.onToast?.(msg.notice);
				return;
			}
			case "withdraw-toast": {
				const msg = raw as { readonly id?: string };
				if (typeof msg.id === "string") {
					callbacks.onWithdrawToast?.(msg.id);
				}
				return;
			}
			case "notification-error": {
				const msg = raw as { readonly error?: string };
				callbacks.onNotificationError?.(msg.error);
				return;
			}
		}
	});

	return unsubscribe;
}

interface UtilityControlMessageToUtility {
	readonly kind: DesktopUtilityMainToUtilityKind;
	readonly payload?: unknown;
}

interface UtilityControlMessageToMain {
	readonly kind: DesktopUtilityToMainKind;
	readonly payload?: unknown;
}

interface DesktopUtilityConnectorOptions {
	readonly daemon: DaemonSidecarProcessPort;
	readonly onToMainMessage?: (message: UtilityControlMessageToMain) => void;
	readonly onHostFacts?: (host: HostRecord) => void;
}

interface OpenedConnectorPort {
	readonly kind: DesktopConnectorPortKind;
	readonly key: string;
	readonly hostId?: string;
	readonly rendererPort: DesktopMessagePort;
}

export interface DesktopUtilityConnectorService {
	readonly daemon: DaemonSidecarProcessPort;
	readonly start: () => Effect.Effect<DaemonSidecarSnapshot, PlatformError>;
	readonly openPort: (request: {
		readonly kind: DesktopConnectorPortKind;
		readonly key: string;
		readonly hostId?: string;
	}) => Effect.Effect<OpenedConnectorPort, PlatformError>;
	readonly emitDirectoryRestore: (input: {
		readonly id: string;
		readonly head: number;
		readonly at?: number;
	}) => Effect.Effect<DesktopDirectoryRestoreEvent, PlatformError>;
	readonly publishDirectoryPatch: (patch: DirectoryPatch) => Effect.Effect<void>;
	readonly publishHostStatus: (hostId: string, status: unknown) => Effect.Effect<void>;
	readonly sendControlToUtility: (message: UtilityControlMessageToUtility) => Effect.Effect<void>;
	readonly restoreEvents: Stream.Stream<DesktopDirectoryRestoreEvent>;
	readonly activeDirectoryPortCount: () => Effect.Effect<number>;
	readonly lastRestoreEvents: () => Effect.Effect<readonly DesktopDirectoryRestoreEvent[]>;
	readonly detachForGuiQuit: () => Effect.Effect<DaemonSidecarSnapshot>;
	readonly relaunchAndReattach: () => Effect.Effect<DaemonSidecarReattachResult, PlatformError>;
	readonly dispose: () => Effect.Effect<void>;
}

export function createDesktopUtilityConnector(
	options: DesktopUtilityConnectorOptions,
): Effect.Effect<DesktopUtilityConnectorService> {
	return Effect.gen(function* () {
		const directoryPorts = new Set<DesktopMessagePort>();
		const allPorts = new Set<DesktopMessagePort>();
		const restorePubSub = yield* PubSub.unbounded<DesktopDirectoryRestoreEvent>();
		const restoreHistoryRef = yield* Ref.make<readonly DesktopDirectoryRestoreEvent[]>([]);
		const onlineRef = yield* Ref.make<boolean>(true);
		const seededRef = yield* Ref.make<boolean>(false);

		const broadcastDirectory = (message: DesktopDirectoryOutboundMessage): void => {
			for (const port of directoryPorts) {
				if (!port.isClosed()) {
					port.postMessage(message);
				}
			}
		};

		const emitDirectoryRestore = (input: {
			readonly id: string;
			readonly head: number;
			readonly at?: number;
		}): Effect.Effect<DesktopDirectoryRestoreEvent, PlatformError> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const decoded = yield* decodeDirectoryRestoreEvent({
					kind: "restore",
					id: input.id,
					head: input.head,
					at: input.at ?? now,
				});
				yield* Ref.update(restoreHistoryRef, (prev) => [...prev, decoded]);
				broadcastDirectory(decoded);
				yield* PubSub.publish(restorePubSub, decoded);
				return decoded;
			});

		return {
			daemon: options.daemon,

			start: () =>
				Effect.gen(function* () {
					const snap = yield* options.daemon.ensureRunning();
					options.onToMainMessage?.({
						kind: "ready",
						payload: { pid: snap.pid, hostId: snap.hostId, instanceId: snap.instanceId },
					});
					return snap;
				}),

			openPort: (request) =>
				Effect.gen(function* () {
					const kind = yield* decodePortKindEffect(request.kind).pipe(
						Effect.mapError((cause) =>
							makePlatformError(
								"bridge_failed",
								`Invalid connector port kind: ${String(request.kind)}`,
								{ channel: "hudson:connector:open", detail: String(cause) },
							),
						),
					);
					const pair = createDesktopMessagePortPair(`${kind}:${request.key}`);
					allPorts.add(pair.utilityPort);
					pair.utilityPort.onClose(() => {
						allPorts.delete(pair.utilityPort);
						directoryPorts.delete(pair.utilityPort);
					});

					if (kind === "directory") {
						directoryPorts.add(pair.utilityPort);
						pair.utilityPort.onMessage((raw) => {
							if (raw === null || typeof raw !== "object" || !("kind" in raw)) {
								return;
							}
							let inboundKind: DesktopDirectoryPortInboundKind;
							try {
								inboundKind = decodeInboundKindSync((raw as { readonly kind: unknown }).kind);
							} catch {
								return;
							}
							if (inboundKind === "seed") {
								Effect.runSync(Ref.set(seededRef, true));
							} else if (inboundKind === "full") {
								pair.utilityPort.postMessage({
									kind: "directory",
									patch: {
										full: true,
										hosts: [],
										threads: [],
										projects: [],
										members: [],
										attention: [],
									},
								});
							}
						});
					} else if (kind === "host") {
						pair.utilityPort.postMessage({
							kind: "ready",
							carrier: "unix",
							blobRelayAvailable: false,
						});
					}

					return {
						kind,
						key: request.key,
						...(request.hostId !== undefined ? { hostId: request.hostId } : {}),
						rendererPort: pair.rendererPort,
					};
				}),

			emitDirectoryRestore,

			publishDirectoryPatch: (patch) =>
				Effect.sync(() => {
					broadcastDirectory({ kind: "directory", patch });
				}),

			publishHostStatus: (hostId, status) =>
				Effect.sync(() => {
					broadcastDirectory({ kind: "status", id: hostId, status });
				}),

			sendControlToUtility: (message) =>
				Effect.gen(function* () {
					if (message.kind === "hub:network") {
						const nextOnline =
							typeof message.payload === "object" &&
							message.payload !== null &&
							"online" in message.payload &&
							typeof (message.payload as { readonly online: unknown }).online === "boolean"
								? (message.payload as { readonly online: boolean }).online
								: true;
						yield* Ref.set(onlineRef, nextOnline);
					}
				}),

			restoreEvents: Stream.fromPubSub(restorePubSub),

			activeDirectoryPortCount: () => Effect.sync(() => directoryPorts.size),

			lastRestoreEvents: () => Ref.get(restoreHistoryRef),

			detachForGuiQuit: () =>
				Effect.gen(function* () {
					for (const port of Array.from(allPorts)) {
						port.close();
					}
					allPorts.clear();
					directoryPorts.clear();
					return yield* options.daemon.detachGuiClient();
				}),

			relaunchAndReattach: () =>
				Effect.gen(function* () {
					const reattached = yield* options.daemon.reattachGuiClient();
					for (const restore of reattached.restoreEvents) {
						yield* emitDirectoryRestore({
							id: restore.id,
							head: restore.head,
							at: restore.at,
						});
					}
					options.onToMainMessage?.({
						kind: "ready",
						payload: {
							pid: reattached.pid,
							hostId: reattached.hostId,
							instanceId: reattached.instanceId,
							survivedQuit: reattached.survivedQuit,
						},
					});
					return reattached;
				}),

			dispose: () =>
				Effect.gen(function* () {
					for (const port of Array.from(allPorts)) {
						port.close();
					}
					allPorts.clear();
					directoryPorts.clear();
					yield* PubSub.shutdown(restorePubSub);
				}),
		};
	});
}
