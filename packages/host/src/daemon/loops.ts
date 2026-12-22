import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DreamCoordinatorService } from "@hudson/project/memory-dream";
import type { IdentityFactoryService } from "@hudson/shared/identity";
import { runArchiveMaintenanceBatch } from "@hudson/store/entry-archive";
import { tryAcquireFileLockSync } from "@hudson/store/lock";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import { type RunAdmissionService, registerIdleLoopWake } from "../admission.ts";
import { makeCalendarFeed } from "../calendar-feed.ts";
import { asRecord } from "../call-support.ts";
import { runHostDreamSweep } from "../daemon-dream.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import { getErrorRouterForStore } from "../error-router.ts";
import type { makeEventTools } from "../event-tools.ts";
import type { GatewayOutageMonitorService } from "../gateway-outage-monitor.ts";
import type { HostOutbox } from "../host-outbox.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostInference } from "../inference.ts";
import type { HostLayout } from "../layout.ts";
import type { PowerInhibitorService } from "../power-inhibitor.ts";
import type { PrPoller } from "../pr-poller.ts";
import { makeIdleRunnerSweep } from "../runner-idle.ts";
import type { RpSocketListenerHandle, RunnerSupervisorService } from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type { ChannelPublisherService } from "../session.ts";
import { DEFAULT_SOURCE_RENEWAL_INTERVAL_MS, makeSourceRenewal } from "../source-renewal.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { TeamSharingService } from "../team-sharing/index.ts";
import { makeHostTeamDispatchContext } from "../team-sharing-hooks.ts";
import type { WorktreeReaper } from "../worktree-reaper.ts";
import {
	DEFAULT_DELIVERY_POLL_INTERVAL_MS,
	DEFAULT_DISK_PRESSURE_INTERVAL_MS,
	DEFAULT_RECONCILE_INTERVAL_MS,
	DEFAULT_SCHEDULER_INTERVAL_MS,
} from "./constants.ts";
import type { DaemonCalls, HostWatchdog } from "./primitives.ts";
import type { DaemonRoomCoordinator } from "./rooms.ts";
import type {
	DaemonRuntimeHandle,
	DaemonRuntimeOptions,
	HostMissionsRuntime,
	TrackedDaemonFibers,
} from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

export const startDaemonBackgroundLoops = ({
	options,
	store,
	identity,
	identityFactory,
	publisher,
	runners,
	admission,
	scheduler,
	missions,
	hostOutbox,
	eventTools,
	calls,
	watchdog,
	rpListener,
	sampleDiskBytes,
	dispatchPendingDeliveriesOnce,
	runSchedulerTickOnce,
	rooms,
	wakes,
	layout,
	gatewayOutageMonitor,
	prPoller,
	worktreeReaper,
	powerInhibitor,
	dreamCoordinator,
	teamSharing,
	deliveries,
	inference,
}: {
	readonly options: DaemonRuntimeOptions;
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly identityFactory: IdentityFactoryService;
	readonly publisher: ChannelPublisherService;
	readonly runners: RunnerSupervisorService;
	readonly admission: RunAdmissionService;
	readonly scheduler: HostSchedulerService;
	readonly missions: HostMissionsRuntime;
	readonly hostOutbox: HostOutbox;
	readonly eventTools: ReturnType<typeof makeEventTools>;
	readonly calls: DaemonCalls;
	readonly watchdog: HostWatchdog;
	readonly rpListener: RpSocketListenerHandle;
	readonly sampleDiskBytes: () => Effect.Effect<bigint>;
	readonly dispatchPendingDeliveriesOnce: DaemonRuntimeHandle["dispatchPendingDeliveriesOnce"];
	readonly runSchedulerTickOnce: DaemonRuntimeHandle["runSchedulerTickOnce"];
	readonly rooms: DaemonRoomCoordinator;
	readonly wakes: DaemonWakes;
	readonly layout?: HostLayout;
	readonly gatewayOutageMonitor?: GatewayOutageMonitorService;
	readonly prPoller?: typeof PrPoller.Service;
	readonly worktreeReaper?: typeof WorktreeReaper.Service;
	readonly powerInhibitor?: PowerInhibitorService;
	readonly dreamCoordinator?: DreamCoordinatorService;
	readonly teamSharing?: TeamSharingService;
	readonly deliveries?: DeliveryLedgerService;
	readonly inference?: HostInference;
}): Effect.Effect<TrackedDaemonFibers, never, Scope.Scope> =>
	Effect.gen(function* () {
		const missionHome = missions.home;
		const errorRouter = getErrorRouterForStore(store, { publisher });
		const outboxFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					yield* wakes.outbox.reset();
					if (!wakes.isShutdown()) {
						yield* hostOutbox.pass.pipe(Effect.ignore);
					}
					const nextDue = yield* hostOutbox.nextDueMs().pipe(Effect.orElseSucceed(() => null));
					const now = yield* Clock.currentTimeMillis;
					const waitMs = nextDue === null ? 5_000 : Math.max(25, Math.min(5_000, nextDue - now));
					yield* wakes.outbox.awaitWithTimeout(waitMs);
				}),
			),
		);
		if (options.rooms) {
			const roomsOpt = options.rooms;
			yield* Effect.addFinalizer(() => Effect.promise(() => roomsOpt.close()));
			yield* rooms.repeat(
				rooms
					.roomSeats()
					.pipe(Effect.flatMap((seats) => Effect.tryPromise(() => roomsOpt.reconcile(seats)))),
				"5 seconds",
			);
		}

		yield* rooms.repeat(rooms.recoverSetups, "60 seconds");

		const reconcileIntervalMs = Math.max(
			10,
			options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
		);
		const diskPressureIntervalMs = Math.max(
			10,
			options.diskPressureIntervalMs ?? DEFAULT_DISK_PRESSURE_INTERVAL_MS,
		);
		const deliveryPollIntervalMs = Math.max(
			10,
			options.deliveryPollIntervalMs ?? DEFAULT_DELIVERY_POLL_INTERVAL_MS,
		);
		const schedulerIntervalMs = Math.max(
			10,
			options.schedulerIntervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS,
		);
		const sourceRenewalIntervalMs = Math.max(
			10,
			options.sourceRenewalIntervalMs ?? DEFAULT_SOURCE_RENEWAL_INTERVAL_MS,
		);

		const reconcileFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.sleep(Duration.millis(reconcileIntervalMs)).pipe(
					Effect.andThen(
						Effect.suspend(() =>
							wakes.isShutdown()
								? Effect.void
								: runners
										.enforceReconnectDeadlines()
										.pipe(
											Effect.andThen(watchdog.pulse()),
											Effect.andThen(
												powerInhibitor
													? powerInhibitor.syncAdmission(admission).pipe(Effect.ignore)
													: Effect.void,
											),
											Effect.ignore,
										),
						),
					),
				),
			),
		);
		if (worktreeReaper) {
			yield* rooms.repeat(
				worktreeReaper.sweepNow.pipe(
					Effect.tapError((err) =>
						Effect.logWarning(`Worktree reaper sweep failed: ${String(err)}`),
					),
					Effect.ignore,
				),
				3_600_000,
			);
		}
		if (prPoller) {
			yield* prPoller.startPollLoop({ isShutdown: wakes.isShutdown });
		}
		if (teamSharing) {
			const teamHooks = makeHostTeamDispatchContext({
				store,
				deliveries,
				publisher,
				triggerDeliveryWake: wakes.delivery.trigger,
				checkoutRoot: layout?.home ?? process.cwd(),
			});
			yield* rooms.repeat(
				teamHooks
					.refreshMeta()
					.pipe(Effect.andThen(teamSharing.carrierAdapter.pollRelayOnce(teamHooks)), Effect.ignore),
				60_000,
			);
		}
		if (dreamCoordinator) {
			yield* Effect.forkScoped(
				Effect.sleep(Duration.millis(5_000)).pipe(
					Effect.andThen(
						Effect.forever(
							Effect.gen(function* () {
								if (!wakes.isShutdown()) {
									yield* runHostDreamSweep({ store, identity, dreamCoordinator, inference });
								}
								yield* Effect.sleep(Duration.millis(3_600_000));
							}),
						),
					),
				),
			);
		}
		if (layout) {
			yield* Effect.forkScoped(
				Effect.sleep(Duration.millis(5_000)).pipe(
					Effect.andThen(
						Effect.forever(
							Effect.gen(function* () {
								if (!wakes.isShutdown()) {
									const resting = yield* store
										.read((tx) =>
											tx.all<{ readonly thread_id: string; readonly directory_path: string }>(
												`SELECT t.thread_id, t.directory_path FROM threads t
												 WHERE t.placement_state = 'here' AND t.lifecycle <> 'deleted'
												 AND NOT EXISTS (SELECT 1 FROM runners r WHERE r.thread_id = t.thread_id AND r.state = 'connected')
												 LIMIT 8`,
											),
										)
										.pipe(Effect.orElseSucceed(() => []));
									for (const row of resting) {
										if (wakes.isShutdown()) break;
										const dbPath = join(row.directory_path, "thread.sqlite");
										if (!existsSync(dbPath)) continue;
										const lock = tryAcquireFileLockSync(
											join(row.directory_path, "thread.lock"),
											"exclusive",
										);
										if (!lock) continue;
										try {
											yield* Effect.scoped(
												openSqliteDatabase(dbPath, "safe", { create: false }).pipe(
													Effect.flatMap((connection) =>
														runArchiveMaintenanceBatch(connection).pipe(
															Effect.tap(() => connection.close),
														),
													),
												),
											).pipe(Effect.ignore);
										} finally {
											lock.release();
										}
									}
								}
								yield* Effect.sleep(Duration.millis(600_000));
							}).pipe(Effect.ignore),
						),
					),
				),
			);
		}
		void gatewayOutageMonitor;

		const diskPressureFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.sleep(Duration.millis(diskPressureIntervalMs)).pipe(
					Effect.andThen(
						Effect.suspend(() =>
							wakes.isShutdown()
								? Effect.void
								: sampleDiskBytes().pipe(
										Effect.flatMap((availableBytes) =>
											admission.evaluateDiskPressure(availableBytes),
										),
										Effect.ignore,
									),
						),
					),
				),
			),
		);

		const deliveryDispatchFiber = yield* Effect.forkScoped(
			options.deliveryPollIntervalMs !== undefined
				? Effect.forever(
						Effect.sleep(Duration.millis(deliveryPollIntervalMs)).pipe(
							Effect.andThen(
								Effect.suspend(() =>
									wakes.isShutdown()
										? Effect.void
										: dispatchPendingDeliveriesOnce().pipe(Effect.ignore),
								),
							),
						),
					)
				: Effect.forever(
						Effect.gen(function* () {
							yield* wakes.delivery.awaitWithTimeout(deliveryPollIntervalMs);
							yield* wakes.delivery.reset();
							if (!wakes.isShutdown()) {
								yield* dispatchPendingDeliveriesOnce().pipe(Effect.ignore);
							}
						}),
					),
		);

		const moveFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					yield* wakes.move.reset();
					if (!wakes.isShutdown()) {
						yield* missions.moves.tick().pipe(Effect.ignore);
					}
					const nextDue = yield* missions.moves.nextDueMs().pipe(Effect.orElseSucceed(() => null));
					const now = yield* Clock.currentTimeMillis;
					const waitMs = nextDue === null ? 5_000 : Math.max(25, Math.min(5_000, nextDue - now));
					yield* wakes.move.awaitWithTimeout(waitMs);
				}),
			),
		);
		const missionFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					yield* wakes.mission.reset();
					if (!wakes.isShutdown()) {
						yield* missions.tick().pipe(Effect.ignore);
					}
					const nextDue = yield* missions.nextDueMs().pipe(Effect.orElseSucceed(() => null));
					const now = yield* Clock.currentTimeMillis;
					const waitMs = nextDue === null ? 60_000 : Math.max(25, Math.min(60_000, nextDue - now));
					yield* wakes.mission.awaitWithTimeout(waitMs);
				}),
			),
		);
		const idleRunners = makeIdleRunnerSweep({
			store,
			settings: () =>
				store.getKv("host:settings").pipe(
					Effect.map(asRecord),
					Effect.orElseSucceed(() => ({})),
				),
			subscribers: (threadId) =>
				publisher.watching(`thread:${threadId}`) +
				publisher.watching(`thread.committed:${threadId}`) +
				publisher.watching(`thread.live:${threadId}`),
			unload: (threadId) => {
				const conn = rpListener.getConnectionForThread(threadId);
				if (!conn) return Effect.succeed(false);
				return conn
					.call("runner.unload", { requestId: identityFactory.uuidv7Sync(), reason: "idle" })
					.pipe(
						Effect.map((reply) => asRecord(reply.result).busy !== true),
						Effect.orElseSucceed(() => false),
					);
			},
		});
		let idleWake = yield* Deferred.make<void>();
		registerIdleLoopWake(store, () => {
			Deferred.doneUnsafe(idleWake, Exit.void);
		});
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				Deferred.doneUnsafe(idleWake, Exit.void);
			}),
		);
		const nextIdleWaitMs = Effect.gen(function* () {
			const settings: Record<string, unknown> = yield* store.getKv("host:settings").pipe(
				Effect.map(asRecord),
				Effect.orElseSucceed(() => ({}) as Record<string, unknown>),
			);
			const rawWithout = settings["runner.idleWithoutSubscribersMs"];
			const rawWith = settings["runner.idleWithSubscribersMs"];
			const withoutSubsMs = typeof rawWithout === "number" && rawWithout >= 0 ? rawWithout : 60_000;
			const withSubsMs = typeof rawWith === "number" && rawWith >= 0 ? rawWith : 600_000;
			const rows = yield* store
				.read((tx) =>
					tx.all<{
						readonly thread_id: string;
						readonly idle_since: number;
						readonly has_work: number;
					}>(
						`SELECT r.thread_id, max(r.started_ms, coalesce((SELECT max(d.updated_ms) FROM deliveries d WHERE d.thread_id = r.thread_id), 0)) AS idle_since,
						 EXISTS(SELECT 1 FROM deliveries d WHERE d.thread_id = r.thread_id AND d.state IN ('pending', 'handed')) AS has_work
						 FROM runners r WHERE r.mode = 'work' AND r.state = 'connected'`,
					),
				)
				.pipe(Effect.orElseSucceed(() => []));
			if (rows.length === 0) return Math.max(25, Math.min(60_000, withoutSubsMs));
			const now = yield* Clock.currentTimeMillis;
			let earliest: number | null = null;
			for (const row of rows) {
				const watchers =
					publisher.watching(`thread:${row.thread_id}`) +
					publisher.watching(`thread.committed:${row.thread_id}`) +
					publisher.watching(`thread.live:${row.thread_id}`);
				const after = watchers > 0 ? withSubsMs : withoutSubsMs;
				const candidate = row.has_work ? now + after : row.idle_since + after;
				if (earliest === null || candidate < earliest) earliest = candidate;
			}
			return earliest === null ? 60_000 : Math.max(25, Math.min(60_000, earliest - now));
		});
		yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					idleWake = yield* Deferred.make<void>();
					if (!wakes.isShutdown()) {
						yield* idleRunners.pipe(Effect.ignore);
					}
					if (wakes.isShutdown()) return yield* Effect.interrupt;
					const waitMs = yield* nextIdleWaitMs;
					yield* Effect.raceFirst(Deferred.await(idleWake), Effect.sleep(Duration.millis(waitMs)));
				}),
			).pipe(Effect.ignore),
		);
		const schedulerFiber = yield* Effect.forkScoped(
			options.schedulerIntervalMs !== undefined
				? Effect.forever(
						Effect.sleep(Duration.millis(schedulerIntervalMs)).pipe(
							Effect.andThen(
								Effect.suspend(() =>
									wakes.isShutdown() || calls.state !== "active"
										? Effect.void
										: runSchedulerTickOnce().pipe(Effect.ignore),
								),
							),
						),
					)
				: Effect.forever(
						Effect.gen(function* () {
							const nextDue = yield* scheduler
								.nextWakeAtMs()
								.pipe(Effect.orElseSucceed(() => null));
							const now = yield* Clock.currentTimeMillis;
							const waitMs =
								nextDue === null
									? schedulerIntervalMs
									: Math.max(10, Math.min(schedulerIntervalMs, nextDue - now));
							yield* wakes.scheduler.awaitWithTimeout(waitMs);
							yield* wakes.scheduler.reset();
							if (!wakes.isShutdown() && calls.state === "active") {
								yield* runSchedulerTickOnce().pipe(Effect.ignore);
							}
						}),
					),
		);

		const CALENDAR_REFRESH_MS = 5 * 60_000;
		const calendarDueAtMs = new Map<string, number>();
		const syncedCalendarScopes = new Set<string>();
		yield* rooms.forkCoalescedScopeWork((scope) => {
			missions.markHomeDirty(scope);
			wakes.mission.trigger();
			if (options.executiveConnectors && !syncedCalendarScopes.has(scope)) {
				calendarDueAtMs.delete(scope);
				wakes.calendar.trigger();
			}
			return rooms.deliverRoomWakes(scope);
		}, 50);
		yield* rooms.everyRoom(rooms.deliverRoomWakes, 60_000);
		yield* rooms.everyRemoteRoom(rooms.deliverRoomWakes, 5_000);
		let calendarFiber: Fiber.Fiber<never, never> | undefined;
		if (options.executiveConnectors) {
			const calendarFeed = makeCalendarFeed({
				connectors: options.executiveConnectors,
				missionHome,
			});
			calendarFiber = yield* Effect.forkScoped(
				Effect.forever(
					Effect.gen(function* () {
						yield* wakes.calendar.reset();
						let waitMs = 60_000;
						if (!wakes.isShutdown()) {
							const scopes = yield* rooms.roomScopes().pipe(Effect.orElseSucceed(() => []));
							const now = yield* Clock.currentTimeMillis;
							const dueScopes: string[] = [];
							for (const { scope } of scopes) {
								const dueAt = calendarDueAtMs.get(scope);
								if (dueAt === undefined || now >= dueAt) {
									dueScopes.push(scope);
								}
							}
							if (dueScopes.length > 0) {
								yield* Effect.forEach(
									dueScopes,
									(scope) =>
										missionHome.homeRoute(scope).pipe(
											Effect.flatMap((route) => {
												if (route?.homeHostId !== identity.hostId) {
													return Clock.currentTimeMillis.pipe(
														Effect.tap((at) =>
															Effect.sync(() => {
																calendarDueAtMs.set(scope, at + 60_000);
															}),
														),
														Effect.asVoid,
													);
												}
												syncedCalendarScopes.add(scope);
												return calendarFeed.sync(scope).pipe(
													Effect.tap(() => errorRouter.withdrawNotice(`calendar:${scope}`)),
													Effect.tapError((err) =>
														errorRouter.reportNotice({
															id: `calendar:${scope}`,
															category: "channel",
															title: "Calendar sync failed",
															message: err instanceof Error ? err.message : String(err),
															cta: { label: "Check settings", target: "settings:connectors" },
														}),
													),
													Effect.andThen(Clock.currentTimeMillis),
													Effect.tap((at) =>
														Effect.sync(() => {
															calendarDueAtMs.set(scope, at + CALENDAR_REFRESH_MS);
														}),
													),
													Effect.asVoid,
												);
											}),
											Effect.ignore,
										),
									{ concurrency: 4, discard: true },
								);
							}
							const after = yield* Clock.currentTimeMillis;
							let nextDue = after + 60_000;
							for (const { scope } of scopes) {
								const dueAt = calendarDueAtMs.get(scope) ?? 0;
								if (dueAt < nextDue) nextDue = dueAt;
							}
							waitMs = Math.max(25, Math.min(60_000, nextDue - after));
						}
						yield* wakes.calendar.awaitWithTimeout(waitMs);
					}),
				),
			);
		}
		const sourceRenewal = makeSourceRenewal({
			missionHome,
			hostOutbox,
			scopes: () => rooms.roomScopes().pipe(Effect.map((rows) => rows.map((r) => r.scope))),
			accountId: () => options.edgeUplink?.accountId,
			hostId: identity.hostId,
		});
		const sourceRenewalFiber = yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					yield* wakes.sourceRenewal.reset();
					if (!wakes.isShutdown() && options.edgeUplink !== undefined) {
						yield* sourceRenewal.pipe(Effect.ignore);
					}
					yield* wakes.sourceRenewal.awaitWithTimeout(sourceRenewalIntervalMs);
				}),
			),
		);
		yield* rooms.repeat(
			rooms.roomScopes().pipe(
				Effect.flatMap((rows) =>
					Effect.forEach(
						rows.filter((row) => row.scope?.startsWith("proj_")),
						(row) => eventTools.declareRoutes(row.scope).pipe(Effect.ignore),
						{ discard: true },
					),
				),
			),
			60_000,
		);

		return {
			outboxFiber,
			reconcileFiber,
			diskPressureFiber,
			deliveryDispatchFiber,
			moveFiber,
			missionFiber,
			calendarFiber,
			schedulerFiber,
			sourceRenewalFiber,
		};
	});
