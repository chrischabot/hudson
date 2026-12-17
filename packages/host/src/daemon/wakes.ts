import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

interface DaemonWakeSignal {
	readonly trigger: () => void;
	readonly reset: () => Effect.Effect<void>;
	readonly awaitWithTimeout: (waitMs: number) => Effect.Effect<void>;
}

export interface DaemonWakes {
	readonly isShutdown: () => boolean;
	readonly markShutdown: () => void;
	readonly wakeAll: () => void;
	readonly delivery: DaemonWakeSignal;
	readonly outbox: DaemonWakeSignal;
	readonly move: DaemonWakeSignal;
	readonly mission: DaemonWakeSignal;
	readonly calendar: DaemonWakeSignal;
	readonly scheduler: DaemonWakeSignal;
	readonly sourceRenewal: DaemonWakeSignal;
}

const makeWakeSignal = (): Effect.Effect<DaemonWakeSignal> =>
	Effect.gen(function* () {
		let deferred = yield* Deferred.make<void>();
		return {
			trigger: () => {
				Deferred.doneUnsafe(deferred, Exit.void);
			},
			reset: () =>
				Effect.gen(function* () {
					deferred = yield* Deferred.make<void>();
				}),
			awaitWithTimeout: (waitMs: number) => {
				const currentWake = deferred;
				return Effect.raceFirst(Deferred.await(currentWake), Effect.sleep(Duration.millis(waitMs)));
			},
		};
	});

export const makeDaemonWakes = (): Effect.Effect<DaemonWakes> =>
	Effect.gen(function* () {
		let shutdownDone = false;
		const delivery = yield* makeWakeSignal();
		const outbox = yield* makeWakeSignal();
		const move = yield* makeWakeSignal();
		const mission = yield* makeWakeSignal();
		const calendar = yield* makeWakeSignal();
		const scheduler = yield* makeWakeSignal();
		const sourceRenewal = yield* makeWakeSignal();
		return {
			isShutdown: () => shutdownDone,
			markShutdown: () => {
				shutdownDone = true;
			},
			wakeAll: () => {
				delivery.trigger();
				outbox.trigger();
				move.trigger();
				mission.trigger();
				calendar.trigger();
				scheduler.trigger();
				sourceRenewal.trigger();
			},
			delivery,
			outbox,
			move,
			mission,
			calendar,
			scheduler,
			sourceRenewal,
		};
	});
