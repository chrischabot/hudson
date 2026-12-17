import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

const ALARM_DISPATCH_BATCH_LIMIT = 128;
const ALARM_NATIVE_RETRY_LIMIT = 6;
const ALARM_EXHAUSTION_RETRY_MS = 60_000;

interface AlarmItem {
	readonly kind: string;
	readonly ref: string;
	readonly dueAt: number;
}

interface AlarmOccurrence extends AlarmItem {
	readonly idempotencyKey: string;
}

interface AlarmMutations {
	readonly schedule: (item: AlarmItem) => void;
	readonly cancel: (item: AlarmItem) => void;
}

type AlarmDisposition = undefined | { readonly rescheduleAt: number };

type AlarmJob =
	| {
			readonly kind: "transactional";
			readonly run: (item: AlarmOccurrence, timers: AlarmMutations) => AlarmDisposition;
	  }
	| {
			readonly kind: "external";
			readonly oncePerTick?: boolean;
			readonly run: (item: AlarmOccurrence) => Effect.Effect<AlarmDisposition, unknown>;
	  };

interface AlarmRecoverySource {
	readonly name: string;
	readonly nextDueAt: (nowMs: number) => number | undefined;
	readonly run: () => Effect.Effect<void, unknown>;
}

interface AlarmRunReport {
	readonly recoveryRuns: number;
	readonly completed: number;
	readonly exhaustedRescheduled: number;
	readonly failures: readonly { readonly item: AlarmItem; readonly error: unknown }[];
	readonly nextAlarmAt: number | null;
}

export interface DurableAlarmServiceApi {
	readonly registerRecovery: (source: AlarmRecoverySource) => void;
	readonly registerJob: (kind: string, job: AlarmJob) => void;
	readonly schedule: (item: AlarmItem) => Effect.Effect<number | null, HubError>;
	readonly cancel: (item: AlarmItem) => Effect.Effect<number | null, HubError>;
	readonly syncPlatformAlarm: () => Effect.Effect<number | null, HubError>;
	readonly runAlarm: (info?: {
		readonly retryCount?: number;
	}) => Effect.Effect<AlarmRunReport, HubError>;
}

interface TimerRow extends Record<string, unknown> {
	readonly due_at: number;
	readonly kind: string;
	readonly ref: string;
}

function assertValidItem(item: AlarmItem): void {
	if (!item.kind || !item.ref) {
		throw hubError("invalid_request", 400, "Alarm kind and ref must be non-empty");
	}
	if (!Number.isSafeInteger(item.dueAt) || item.dueAt < 0) {
		throw hubError("invalid_request", 400, "Alarm dueAt must be a non-negative safe integer");
	}
}

function toOccurrence(item: AlarmItem): AlarmOccurrence {
	return {
		...item,
		idempotencyKey: JSON.stringify([item.kind, item.ref, item.dueAt]),
	};
}

export function makeDurableAlarmService(storage: DurableStoragePort): DurableAlarmServiceApi {
	const recoveries: AlarmRecoverySource[] = [];
	const jobs = new Map<string, AlarmJob>();

	const earliestDueSync = (nowMs: number): number | null => {
		const row = queryOne<{ due_at: number }>(
			storage.sql,
			`SELECT due_at FROM timers ORDER BY due_at ASC, kind ASC, ref ASC LIMIT 1`,
		);
		let earliest: number | null = row ? row.due_at : null;
		for (const source of recoveries) {
			const recDue = source.nextDueAt(nowMs);
			if (recDue !== undefined && (earliest === null || recDue < earliest)) {
				earliest = recDue;
			}
		}
		return earliest;
	};

	const syncPlatformAlarm: DurableAlarmServiceApi["syncPlatformAlarm"] = () =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const earliest = yield* runTx(storage, () => earliestDueSync(nowMs));
			const current = yield* Effect.tryPromise({
				try: () => storage.getAlarm(),
				catch: (error) =>
					hubError("storage_error", 500, error instanceof Error ? error.message : String(error)),
			});
			// invariant(R10): never clear or push back a nearer alarm inserted by a concurrent operation
			if (earliest === null) {
				if (current !== null) {
					const recheck = yield* runTx(storage, () => earliestDueSync(nowMs));
					if (recheck === null) {
						yield* Effect.tryPromise({
							try: () => storage.deleteAlarm(),
							catch: (error) =>
								hubError(
									"storage_error",
									500,
									error instanceof Error ? error.message : String(error),
								),
						});
					}
					return recheck;
				}
				return null;
			}
			if (current === null || earliest < current || current <= nowMs) {
				yield* Effect.tryPromise({
					try: () => storage.setAlarm(earliest),
					catch: (error) =>
						hubError("storage_error", 500, error instanceof Error ? error.message : String(error)),
				});
			}
			return earliest;
		});

	const scheduleInTx = (item: AlarmItem): void => {
		assertValidItem(item);
		execRun(
			storage.sql,
			`INSERT OR IGNORE INTO timers (due_at, kind, ref) VALUES (?, ?, ?)`,
			item.dueAt,
			item.kind,
			item.ref,
		);
	};

	const cancelInTx = (item: AlarmItem): void => {
		execRun(
			storage.sql,
			`DELETE FROM timers WHERE due_at = ? AND kind = ? AND ref = ?`,
			item.dueAt,
			item.kind,
			item.ref,
		);
	};

	const mutations: AlarmMutations = {
		schedule: scheduleInTx,
		cancel: cancelInTx,
	};

	return {
		registerRecovery(source) {
			recoveries.push(source);
		},

		registerJob(kind, job) {
			if (!kind) throw hubError("invalid_request", 400, "Alarm job kind must be non-empty");
			if (jobs.has(kind)) throw hubError("conflict", 409, `Alarm job already registered: ${kind}`);
			jobs.set(kind, job);
		},

		schedule(item) {
			return Effect.gen(function* () {
				yield* runTx(storage, () => scheduleInTx(item));
				return yield* syncPlatformAlarm();
			});
		},

		cancel(item) {
			return Effect.gen(function* () {
				yield* runTx(storage, () => cancelInTx(item));
				return yield* syncPlatformAlarm();
			});
		},

		syncPlatformAlarm,

		runAlarm(info) {
			return Effect.gen(function* () {
				const retryCount = info?.retryCount ?? 0;
				const nowMs = yield* Clock.currentTimeMillis;

				// invariant(R10): recovery sources always execute before regular due timer items
				let recoveryRuns = 0;
				for (const source of recoveries) {
					const due = source.nextDueAt(nowMs);
					if (due !== undefined && due <= nowMs) {
						yield* source
							.run()
							.pipe(
								Effect.mapError((error) =>
									hubError(
										"storage_error",
										500,
										error instanceof Error ? error.message : String(error),
									),
								),
							);
						recoveryRuns++;
					}
				}

				const dueItems = yield* runTx(storage, () => {
					const rows = queryAll<TimerRow>(
						storage.sql,
						`SELECT due_at, kind, ref FROM timers
						 WHERE due_at <= ?
						 ORDER BY due_at ASC, kind ASC, ref ASC
						 LIMIT ?`,
						nowMs,
						ALARM_DISPATCH_BATCH_LIMIT,
					);
					return rows.map(
						(row): AlarmItem => ({
							dueAt: row.due_at,
							kind: row.kind,
							ref: row.ref,
						}),
					);
				});

				let completed = 0;
				let exhaustedRescheduled = 0;
				const failures: { readonly item: AlarmItem; readonly error: unknown }[] = [];
				const ranOnceKinds = new Set<string>();

				for (const item of dueItems) {
					const job = jobs.get(item.kind);
					if (!job) {
						yield* runTx(storage, () => cancelInTx(item));
						continue;
					}
					const occ = toOccurrence(item);
					if (job.kind === "transactional") {
						const outcome = yield* Effect.try({
							try: () =>
								storage.transactionSync(() => {
									const stillPresent = queryOne<TimerRow>(
										storage.sql,
										`SELECT due_at, kind, ref FROM timers WHERE due_at = ? AND kind = ? AND ref = ?`,
										item.dueAt,
										item.kind,
										item.ref,
									);
									if (!stillPresent) return false;
									const disposition = job.run(occ, mutations);
									cancelInTx(item);
									if (disposition?.rescheduleAt !== undefined) {
										scheduleInTx({
											kind: item.kind,
											ref: item.ref,
											dueAt: disposition.rescheduleAt,
										});
									}
									return true;
								}),
							catch: (error) => error,
						}).pipe(Effect.result);

						if (outcome._tag === "Success") {
							if (outcome.success) completed++;
						} else {
							failures.push({ item, error: outcome.failure });
							if (retryCount >= ALARM_NATIVE_RETRY_LIMIT) {
								const rescheduleAt = (yield* Clock.currentTimeMillis) + ALARM_EXHAUSTION_RETRY_MS;
								yield* runTx(storage, () => {
									cancelInTx(item);
									scheduleInTx({ kind: item.kind, ref: item.ref, dueAt: rescheduleAt });
								});
								exhaustedRescheduled++;
							}
						}
					} else {
						if (job.oncePerTick && ranOnceKinds.has(item.kind)) continue;
						if (job.oncePerTick) ranOnceKinds.add(item.kind);

						const outcome = yield* job.run(occ).pipe(Effect.result);
						if (outcome._tag === "Success") {
							yield* runTx(storage, () => {
								// invariant(R10): recheck exact occurrence before committing external alarm disposition
								const stillPresent = queryOne<TimerRow>(
									storage.sql,
									`SELECT due_at, kind, ref FROM timers WHERE due_at = ? AND kind = ? AND ref = ?`,
									item.dueAt,
									item.kind,
									item.ref,
								);
								if (!stillPresent) return;
								cancelInTx(item);
								if (outcome.success?.rescheduleAt !== undefined) {
									scheduleInTx({
										kind: item.kind,
										ref: item.ref,
										dueAt: outcome.success.rescheduleAt,
									});
								}
							});
							completed++;
						} else {
							failures.push({ item, error: outcome.failure });
							if (retryCount >= ALARM_NATIVE_RETRY_LIMIT) {
								const rescheduleAt = (yield* Clock.currentTimeMillis) + ALARM_EXHAUSTION_RETRY_MS;
								yield* runTx(storage, () => {
									cancelInTx(item);
									scheduleInTx({ kind: item.kind, ref: item.ref, dueAt: rescheduleAt });
								});
								exhaustedRescheduled++;
							}
						}
					}
				}

				const nextAlarmAt = yield* syncPlatformAlarm();
				if (failures.length > 0 && retryCount < ALARM_NATIVE_RETRY_LIMIT) {
					return yield* Effect.fail(
						hubError(
							"unavailable",
							503,
							`Alarm failed (${failures.length} items) for native retry`,
							{
								retryCount,
							},
						),
					);
				}
				return {
					recoveryRuns,
					completed,
					exhaustedRescheduled,
					failures,
					nextAlarmAt,
				};
			});
		},
	};
}
