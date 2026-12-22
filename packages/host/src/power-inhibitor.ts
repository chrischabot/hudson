import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { RunAdmissionService } from "./admission.ts";

export const DEFAULT_POWER_INHIBITOR_LINGER_MS = 30_000;

export interface PowerInhibitorProcess {
	readonly pid: number | undefined;
	readonly kill: (signal?: NodeJS.Signals | number) => void;
	readonly exited: Promise<number | null>;
}

export type PowerInhibitorSpawner = (argv: readonly [string, ...string[]]) => PowerInhibitorProcess;

export interface PowerInhibitorOptions {
	readonly lingerMs?: number;
	readonly platform?: NodeJS.Platform;
	readonly targetPid?: number;
	readonly spawn?: PowerInhibitorSpawner;
}

export interface PowerInhibitorStatus {
	readonly active: boolean;
	readonly lingering: boolean;
	readonly activeKeys: readonly string[];
	readonly lingerUntilMs: number | null;
	readonly inhibitorPid: number | null;
	readonly spawnCount: number;
	readonly command: readonly string[] | null;
}

export interface PowerInhibitorService {
	readonly beginActivity: (key: string) => Effect.Effect<void>;
	readonly endActivity: (key: string) => Effect.Effect<void>;
	readonly acquireActivity: (key: string) => Effect.Effect<void, never, Scope.Scope>;
	readonly syncAdmission: (
		admission: Pick<RunAdmissionService, "powerInhibitorState">,
	) => Effect.Effect<void>;
	readonly status: () => Effect.Effect<PowerInhibitorStatus>;
}

export class PowerInhibitor extends Context.Service<PowerInhibitor, PowerInhibitorService>()(
	"@hudson/host/PowerInhibitor",
) {}

export function powerInhibitorCommand(
	platform: NodeJS.Platform = process.platform,
	targetPid: number = process.pid,
): readonly [string, ...string[]] | null {
	if (platform === "darwin") {
		return ["caffeinate", "-i", "-w", String(targetPid)];
	}
	if (platform === "linux") {
		return [
			"systemd-inhibit",
			"--what=idle:sleep",
			"--who=Hudson",
			"--why=Active Hudson run or transfer",
			"--mode=block",
			"cat",
		];
	}
	return null;
}

const defaultSpawner: PowerInhibitorSpawner = (argv) => {
	const proc = Bun.spawn([...argv], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "ignore",
	});
	return {
		pid: proc.pid,
		kill: (signal) => {
			try {
				proc.stdin?.end();
			} catch {}
			try {
				proc.kill(signal);
			} catch {}
		},
		exited: proc.exited,
	};
};

export function makePowerInhibitor(
	options: PowerInhibitorOptions = {},
): Effect.Effect<PowerInhibitorService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const semaphore = yield* Semaphore.make(1);
		const lingerMs = Math.max(0, options.lingerMs ?? DEFAULT_POWER_INHIBITOR_LINGER_MS);
		const platform = options.platform ?? process.platform;
		const targetPid = options.targetPid ?? process.pid;
		const spawnFn = options.spawn ?? defaultSpawner;
		const command = powerInhibitorCommand(platform, targetPid);

		const activeKeys = new Set<string>();
		let child: PowerInhibitorProcess | undefined;
		let lingerFiber: Fiber.Fiber<void, never> | undefined;
		let lingerUntilMs: number | null = null;
		let logicalActive = false;
		let spawnCount = 0;
		let closed = false;

		const stopChild = () => {
			const running = child;
			child = undefined;
			logicalActive = false;
			lingerUntilMs = null;
			if (running !== undefined) {
				try {
					running.kill("SIGTERM");
				} catch {}
			}
		};

		const ensureChild = () => {
			logicalActive = true;
			if (child !== undefined || command === null || closed) return;
			try {
				const spawned = spawnFn(command);
				child = spawned;
				spawnCount += 1;
				void spawned.exited.then(() => {
					if (child === spawned) child = undefined;
				});
			} catch {
				child = undefined;
			}
		};

		const cancelLinger = Effect.gen(function* () {
			const existing = lingerFiber;
			lingerFiber = undefined;
			lingerUntilMs = null;
			if (existing !== undefined) {
				yield* Fiber.interrupt(existing).pipe(Effect.ignore);
			}
		});

		const scheduleLinger = (delayMs: number) =>
			Effect.gen(function* () {
				yield* cancelLinger;
				if (closed) return;
				if (delayMs <= 0) {
					stopChild();
					return;
				}
				const nowMs = yield* Clock.currentTimeMillis;
				lingerUntilMs = nowMs + delayMs;
				const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
					Effect.andThen(
						semaphore.withPermits(1)(
							Effect.sync(() => {
								lingerFiber = undefined;
								if (activeKeys.size === 0 && !closed) {
									stopChild();
								}
							}),
						),
					),
					Effect.forkIn(scope),
				);
				lingerFiber = fiber;
			});

		yield* Scope.addFinalizer(
			scope,
			semaphore.withPermits(1)(
				Effect.gen(function* () {
					closed = true;
					activeKeys.clear();
					yield* cancelLinger;
					stopChild();
				}),
			),
		);

		const beginActivity: PowerInhibitorService["beginActivity"] = (key) =>
			semaphore.withPermits(1)(
				Effect.gen(function* () {
					if (closed) return;
					activeKeys.add(key);
					yield* cancelLinger;
					ensureChild();
				}),
			);

		const endActivity: PowerInhibitorService["endActivity"] = (key) =>
			semaphore.withPermits(1)(
				Effect.gen(function* () {
					if (closed) return;
					activeKeys.delete(key);
					if (activeKeys.size === 0 && logicalActive) {
						yield* scheduleLinger(lingerMs);
					}
				}),
			);

		const acquireActivity: PowerInhibitorService["acquireActivity"] = (key) =>
			Effect.acquireRelease(beginActivity(key), () => endActivity(key));

		const syncAdmission: PowerInhibitorService["syncAdmission"] = (admission) =>
			Effect.gen(function* () {
				const state = yield* admission.powerInhibitorState();
				const nowMs = yield* Clock.currentTimeMillis;
				yield* semaphore.withPermits(1)(
					Effect.gen(function* () {
						if (closed) return;
						const busy = state.activeRuns > 0 || state.activeTransfers > 0;
						if (busy) {
							yield* cancelLinger;
							ensureChild();
							return;
						}
						if (activeKeys.size > 0) return;
						if (!state.active) {
							yield* cancelLinger;
							stopChild();
							return;
						}
						const remainingMs =
							state.graceUntilMs !== null ? Math.max(0, state.graceUntilMs - nowMs) : lingerMs;
						if (logicalActive) {
							if (lingerFiber === undefined) {
								yield* scheduleLinger(remainingMs);
							}
						} else if (remainingMs > 0) {
							ensureChild();
							yield* scheduleLinger(remainingMs);
						}
					}),
				);
			});

		const status: PowerInhibitorService["status"] = () =>
			semaphore.withPermits(1)(
				Effect.sync(() => ({
					active: logicalActive,
					lingering: lingerFiber !== undefined && activeKeys.size === 0,
					activeKeys: [...activeKeys].sort(),
					lingerUntilMs,
					inhibitorPid: child?.pid ?? null,
					spawnCount,
					command,
				})),
			);

		return {
			beginActivity,
			endActivity,
			acquireActivity,
			syncAdmission,
			status,
		};
	});
}

export const PowerInhibitorLive = (
	options: PowerInhibitorOptions = {},
): Layer.Layer<PowerInhibitor> => Layer.effect(PowerInhibitor)(makePowerInhibitor(options));
