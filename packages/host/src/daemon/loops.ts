import type { IdentityFactoryService } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type { RunAdmissionService } from "../admission.ts";
import { makeCalendarFeed } from "../calendar-feed.ts";
import { asRecord } from "../call-support.ts";
import type { makeEventTools } from "../event-tools.ts";
import type { HostOutbox } from "../host-outbox.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { makeIdleRunnerSweep } from "../runner-idle.ts";
import type { RpSocketListenerHandle, RunnerSupervisorService } from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type { ChannelPublisherService } from "../session.ts";
import { DEFAULT_SOURCE_RENEWAL_INTERVAL_MS, makeSourceRenewal } from "../source-renewal.ts";
import type { HostStoreWorkerService } from "../store.ts";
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
}): Effect.Effect<TrackedDaemonFibers, never, Scope.Scope> =>
	Effect.gen(function* () {
		const missionHome = missions.home;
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
										.pipe(Effect.andThen(watchdog.pulse()), Effect.ignore),
						),
					),
				),
			),
		);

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
			subscribers: (threadId) => publisher.watching(`thread:${threadId}`),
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
		yield* rooms.repeat(
			Effect.suspend(() => (wakes.isShutdown() ? Effect.void : idleRunners)),
			1_000,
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
