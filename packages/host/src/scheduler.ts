import {
	MAX_SCHEDULE_JITTER_MS,
	nextFireSlot,
	type ScheduleSpec,
	scheduleJitter,
} from "@hudson/events/schedule";
import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import { HostStoreError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

interface DurableScheduleInput {
	readonly scheduleId: string;
	readonly ownerKind: string;
	readonly ownerId: string;
	readonly jobName: string;
	readonly spec: ScheduleSpec;
	readonly timezone?: string;
	readonly exact?: boolean;
	readonly payload?: unknown;
}

interface DurableScheduleRow {
	readonly schedule_id: string;
	readonly owner_kind: string;
	readonly owner_id: string;
	readonly job_name: string;
	readonly spec_json: string;
	readonly timezone: string;
	readonly jitter_ms: number;
	readonly enabled: number;
	readonly disabled_reason: string | null;
	readonly next_due_ms: number | null;
	readonly slot_ms: number | null;
	readonly last_slot_ms: number | null;
	readonly payload_json: string;
	readonly created_ms: number;
	readonly updated_ms: number;
}

interface ReservedOccurrence {
	readonly runKey: string;
	readonly scheduleId: string;
	readonly jobName: string;
	readonly slotMs: number;
	readonly requestId: string;
	readonly payload: unknown;
}

interface SleepWakeEvent {
	readonly wallJumpMs: number;
	readonly monotonicDeltaMs: number;
	readonly detectedAtMs: number;
}

export interface HostSchedulerService {
	readonly registerSchedule: (
		input: DurableScheduleInput,
	) => Effect.Effect<DurableScheduleRow, HostStoreError>;
	readonly disableSchedule: (
		scheduleId: string,
		reason: string,
	) => Effect.Effect<void, HostStoreError>;
	readonly collectDueOccurrences: () => Effect.Effect<
		readonly ReservedOccurrence[],
		HostStoreError
	>;
	readonly listReservedOccurrences: (
		limit?: number,
	) => Effect.Effect<readonly ReservedOccurrence[], HostStoreError>;
	readonly nextWakeAtMs: () => Effect.Effect<number | null, HostStoreError>;
	readonly markOccurrenceDone: (
		runKey: string,
		result?: unknown,
	) => Effect.Effect<void, HostStoreError>;
	readonly markOccurrenceFailed: (
		runKey: string,
		error?: unknown,
	) => Effect.Effect<void, HostStoreError>;
	readonly recordOccurrenceRetry: (
		runKey: string,
		retryDelayMs?: number,
		error?: unknown,
	) => Effect.Effect<void, HostStoreError>;
	readonly setDeadline: (
		key: string,
		dueAtMs: number,
		callback: () => Effect.Effect<void, unknown>,
		retryDelayMs?: number,
	) => Effect.Effect<void>;
	readonly cancelDeadline: (key: string) => Effect.Effect<boolean>;
	readonly onSleepWake: (listener: (event: SleepWakeEvent) => Effect.Effect<void>) => () => void;
	readonly tick: () => Effect.Effect<
		{
			readonly firedDeadlines: number;
			readonly reservedOccurrences: readonly ReservedOccurrence[];
			readonly sleepWakeDetected: SleepWakeEvent | null;
		},
		HostStoreError
	>;
	readonly startLoop: (
		intervalMs?: number,
	) => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
}

interface KeyedDeadline {
	readonly key: string;
	readonly token: symbol;
	dueAtMs: number;
	readonly callback: () => Effect.Effect<void, unknown>;
	readonly retryDelayMs: number | undefined;
}

const SLEEP_WAKE_DRIFT_THRESHOLD_MS = 10_000;
const MAX_RESERVED_REPLAY_PER_TICK = 50;

interface ReservedOccurrenceRow {
	readonly run_key: string;
	readonly schedule_id: string;
	readonly job_name: string;
	readonly slot_ms: number;
	readonly request_id: string;
	readonly payload_json: string;
}

function parseOccurrencePayload(payloadJson: string): unknown {
	try {
		return JSON.parse(payloadJson) as unknown;
	} catch {
		return {};
	}
}

function queryReservedOccurrences(
	tx: SqliteReadSyncTx,
	nowMs: number,
	limit: number,
	ignoreBackoff: boolean,
): ReservedOccurrence[] {
	const rows = tx.all<ReservedOccurrenceRow>(
		`SELECT r.run_key, r.schedule_id, s.job_name, r.slot_ms, r.request_id, r.payload_json
		 FROM host_schedule_runs r
		 JOIN host_schedules s ON s.schedule_id = r.schedule_id
		 WHERE r.state = 'reserved'
		   AND (? = 1 OR r.next_retry_ms IS NULL OR r.next_retry_ms <= ?)
		 ORDER BY r.slot_ms ASC, r.created_ms ASC
		 LIMIT ?`,
		ignoreBackoff ? 1 : 0,
		nowMs,
		Math.max(0, Math.floor(limit)),
	);
	return rows.map((row) => ({
		runKey: row.run_key,
		scheduleId: row.schedule_id,
		jobName: row.job_name,
		slotMs: row.slot_ms,
		requestId: row.request_id,
		payload: parseOccurrencePayload(row.payload_json),
	}));
}

function computeNextDueSlot(
	spec: ScheduleSpec,
	afterMs: number,
	timezone: string,
	jitterMs: number,
	scheduleId: string,
	exact: boolean,
):
	| { readonly ok: true; readonly slotMs: number | null; readonly dueAtMs: number | null }
	| { readonly ok: false; readonly reason: string } {
	try {
		// invariant(P0-OS-01): compute raw slot with exact: true so advancing strictly past slotMs never rewinds across jitter into the same :00 slot.
		const fire = nextFireSlot(spec, afterMs, timezone, {
			id: scheduleId,
			exact: true,
		});
		if (fire === null) {
			return { ok: true, slotMs: null, dueAtMs: null };
		}
		const dueAtMs = exact ? fire.slot : fire.slot + jitterMs;
		return { ok: true, slotMs: fire.slot, dueAtMs };
	} catch (error) {
		return {
			ok: false,
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

export function makeHostScheduler(
	store: HostStoreWorkerService,
	hooks?: { readonly onWake?: () => void; readonly hostId?: string },
): HostSchedulerService {
	const deadlines = new Map<string, KeyedDeadline>();
	const sleepListeners = new Set<(event: SleepWakeEvent) => Effect.Effect<void>>();
	let lastWallMs: number | undefined;
	let lastMonoNs: bigint | undefined;
	let ignoreBackoffOnNextCollect = true;

	const registerSchedule: HostSchedulerService["registerSchedule"] = (input) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const timezone = input.timezone ?? "UTC";
			const exact = input.exact ?? false;

			return yield* store
				.write((tx, writeNowMs) => {
					let hostId = hooks?.hostId;
					if (!hostId) {
						const metaHost = tx.get<{ readonly value_json: string }>(
							"SELECT value_json FROM daemon_meta WHERE key = 'host_id'",
						);
						if (metaHost) {
							try {
								const parsed = JSON.parse(metaHost.value_json);
								if (typeof parsed === "string" && parsed.length > 0) hostId = parsed;
							} catch {}
						}
					}
					const jitterMs = exact
						? 0
						: scheduleJitter(input.scheduleId, MAX_SCHEDULE_JITTER_MS, hostId);
					const next = computeNextDueSlot(
						input.spec,
						nowMs - 1,
						timezone,
						jitterMs,
						input.scheduleId,
						exact,
					);
					const enabled = next.ok && next.dueAtMs !== null ? 1 : 0;
					const disabledReason = next.ok ? null : next.reason;
					const nextDueMs = next.ok ? next.dueAtMs : null;
					const nextSlotMs = next.ok ? next.slotMs : null;
					const specJson = canonicalJson({ ...input.spec, exact });
					const payloadJson = canonicalJson(input.payload ?? {});

					tx.run(
						`INSERT INTO host_schedules(
						schedule_id, owner_kind, owner_id, job_name, spec_json, timezone,
						jitter_ms, enabled, disabled_reason, next_due_ms, slot_ms, last_slot_ms,
						payload_json, created_ms, updated_ms
					) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
					ON CONFLICT(schedule_id) DO UPDATE SET
						spec_json = excluded.spec_json,
						timezone = excluded.timezone,
						jitter_ms = excluded.jitter_ms,
						enabled = excluded.enabled,
						disabled_reason = excluded.disabled_reason,
						next_due_ms = excluded.next_due_ms,
						slot_ms = excluded.slot_ms,
						payload_json = excluded.payload_json,
						updated_ms = excluded.updated_ms`,
						input.scheduleId,
						input.ownerKind,
						input.ownerId,
						input.jobName,
						specJson,
						timezone,
						jitterMs,
						enabled,
						disabledReason,
						nextDueMs,
						nextSlotMs,
						payloadJson,
						writeNowMs,
						writeNowMs,
					);

					const row = tx.get<DurableScheduleRow>(
						"SELECT * FROM host_schedules WHERE schedule_id = ?",
						input.scheduleId,
					);
					if (!row) {
						throw new HostStoreError({
							code: "not_found",
							message: `Schedule ${input.scheduleId} disappeared after insert`,
						});
					}
					return row;
				})
				.pipe(Effect.tap(() => Effect.sync(() => hooks?.onWake?.())));
		});

	const disableSchedule: HostSchedulerService["disableSchedule"] = (scheduleId, reason) =>
		store
			.write((tx, nowMs) => {
				tx.run(
					`UPDATE host_schedules
					 SET enabled = 0, disabled_reason = ?, next_due_ms = NULL, updated_ms = ?
					 WHERE schedule_id = ?`,
					reason,
					nowMs,
					scheduleId,
				);
			})
			.pipe(Effect.asVoid);

	const listReservedOccurrences: HostSchedulerService["listReservedOccurrences"] = (
		limit = MAX_RESERVED_REPLAY_PER_TICK,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			return yield* store.read((tx) => queryReservedOccurrences(tx, nowMs, limit, true));
		});

	const collectDueOccurrences: HostSchedulerService["collectDueOccurrences"] = () =>
		Effect.gen(function* () {
			const readNowMs = yield* Clock.currentTimeMillis;
			const ignoreBackoff = ignoreBackoffOnNextCollect;
			const hasDue = yield* store.read(
				(tx) =>
					tx.get(
						`SELECT 1 FROM host_schedule_runs
						 WHERE state = 'reserved'
						   AND (? = 1 OR next_retry_ms IS NULL OR next_retry_ms <= ?)
						 LIMIT 1`,
						ignoreBackoff ? 1 : 0,
						readNowMs,
					) !== undefined ||
					tx.get(
						`SELECT 1 FROM host_schedules
						 WHERE enabled = 1 AND next_due_ms IS NOT NULL AND next_due_ms <= ?
						 LIMIT 1`,
						readNowMs,
					) !== undefined,
			);
			if (!hasDue) {
				ignoreBackoffOnNextCollect = false;
				return [];
			}
			return yield* store.write((tx, nowMs) => {
				const pendingReserved = queryReservedOccurrences(
					tx,
					nowMs,
					MAX_RESERVED_REPLAY_PER_TICK,
					ignoreBackoff,
				);
				const reserved: ReservedOccurrence[] = [...pendingReserved];
				const seenRunKeys = new Set(pendingReserved.map((occ) => occ.runKey));

				const dueSchedules = tx.all<DurableScheduleRow>(
					`SELECT * FROM host_schedules
					 WHERE enabled = 1 AND next_due_ms IS NOT NULL AND next_due_ms <= ?
					 ORDER BY next_due_ms ASC`,
					nowMs,
				);

				for (const sched of dueSchedules) {
					let parsedSpec: (ScheduleSpec & { readonly exact?: boolean }) | undefined;
					try {
						parsedSpec = JSON.parse(sched.spec_json) as ScheduleSpec & { readonly exact?: boolean };
					} catch {
						tx.run(
							`UPDATE host_schedules
							 SET enabled = 0, disabled_reason = 'invalid_spec_json', next_due_ms = NULL, updated_ms = ?
							 WHERE schedule_id = ?`,
							nowMs,
							sched.schedule_id,
						);
						continue;
					}

					const { exact: rawExact, ...pureSpec } = parsedSpec;
					const exact = rawExact === true;
					const slotMs =
						sched.slot_ms ??
						Math.max(0, (sched.next_due_ms ?? nowMs) - (exact ? 0 : sched.jitter_ms));
					const runKey = `run_${derivedKey("hudson/schedule-run/v1", sched.schedule_id, String(slotMs))}`;
					const requestId = `req_${derivedKey("hudson/schedule-req/v1", sched.schedule_id, String(slotMs))}`;

					const existingRun = tx.get<{ readonly run_key: string }>(
						"SELECT run_key FROM host_schedule_runs WHERE run_key = ?",
						runKey,
					);
					if (!existingRun) {
						tx.run(
							`INSERT INTO host_schedule_runs(
								run_key, schedule_id, slot_ms, request_id, state, attempts, payload_json, created_ms, updated_ms
							) VALUES(?, ?, ?, ?, 'reserved', 0, ?, ?, ?)`,
							runKey,
							sched.schedule_id,
							slotMs,
							requestId,
							sched.payload_json,
							nowMs,
							nowMs,
						);
						if (!seenRunKeys.has(runKey)) {
							seenRunKeys.add(runKey);
							reserved.push({
								runKey,
								scheduleId: sched.schedule_id,
								jobName: sched.job_name,
								slotMs,
								requestId,
								payload: parseOccurrencePayload(sched.payload_json),
							});
						}
					}

					const next = computeNextDueSlot(
						pureSpec as ScheduleSpec,
						slotMs,
						sched.timezone,
						sched.jitter_ms,
						sched.schedule_id,
						exact,
					);
					if (!next.ok) {
						tx.run(
							`UPDATE host_schedules
							 SET enabled = 0, disabled_reason = ?, last_slot_ms = ?, slot_ms = NULL, next_due_ms = NULL, updated_ms = ?
							 WHERE schedule_id = ?`,
							next.reason,
							slotMs,
							nowMs,
							sched.schedule_id,
						);
					} else if (next.dueAtMs === null) {
						tx.run(
							`UPDATE host_schedules
							 SET enabled = 0, last_slot_ms = ?, slot_ms = NULL, next_due_ms = NULL, updated_ms = ?
							 WHERE schedule_id = ?`,
							slotMs,
							nowMs,
							sched.schedule_id,
						);
					} else {
						tx.run(
							`UPDATE host_schedules
							 SET last_slot_ms = ?, slot_ms = ?, next_due_ms = ?, updated_ms = ?
							 WHERE schedule_id = ?`,
							slotMs,
							next.slotMs,
							next.dueAtMs,
							nowMs,
							sched.schedule_id,
						);
					}
				}

				ignoreBackoffOnNextCollect = false;
				return reserved;
			});
		});

	const nextWakeAtMs: HostSchedulerService["nextWakeAtMs"] = () =>
		store.read((tx) => {
			const schedDue = tx.get<{ readonly due: number | null }>(
				"SELECT MIN(next_due_ms) AS due FROM host_schedules WHERE enabled = 1 AND next_due_ms IS NOT NULL",
			)?.due;
			const retryDue = tx.get<{ readonly due: number | null }>(
				"SELECT MIN(COALESCE(next_retry_ms, 0)) AS due FROM host_schedule_runs WHERE state = 'reserved'",
			)?.due;
			let earliest: number | null = null;
			for (const candidate of [schedDue, retryDue]) {
				if (typeof candidate === "number" && (earliest === null || candidate < earliest)) {
					earliest = candidate;
				}
			}
			for (const d of deadlines.values()) {
				if (earliest === null || d.dueAtMs < earliest) {
					earliest = d.dueAtMs;
				}
			}
			return earliest;
		});

	const markOccurrenceDone: HostSchedulerService["markOccurrenceDone"] = (runKey, result) =>
		store
			.write((tx, nowMs) => {
				tx.run(
					`UPDATE host_schedule_runs
					 SET state = 'done', next_retry_ms = NULL, result_json = ?, updated_ms = ?
					 WHERE run_key = ?`,
					result === undefined ? null : canonicalJson(result),
					nowMs,
					runKey,
				);
			})
			.pipe(Effect.asVoid);

	const markOccurrenceFailed: HostSchedulerService["markOccurrenceFailed"] = (runKey, error) =>
		store
			.write((tx, nowMs) => {
				tx.run(
					`UPDATE host_schedule_runs
					 SET state = 'failed', next_retry_ms = NULL, result_json = ?, updated_ms = ?
					 WHERE run_key = ?`,
					error === undefined ? null : canonicalJson(error),
					nowMs,
					runKey,
				);
			})
			.pipe(Effect.asVoid);

	const recordOccurrenceRetry: HostSchedulerService["recordOccurrenceRetry"] = (
		runKey,
		retryDelayMs,
		error,
	) =>
		store
			.write((tx, nowMs) => {
				const row = tx.get<{ readonly attempts: number }>(
					"SELECT attempts FROM host_schedule_runs WHERE run_key = ? AND state = 'reserved'",
					runKey,
				);
				if (!row) return;
				const delayMs =
					retryDelayMs !== undefined
						? Math.max(0, Math.floor(retryDelayMs))
						: row.attempts === 0
							? 0
							: Math.min(60_000, 500 * 2 ** Math.min(row.attempts - 1, 7));
				tx.run(
					`UPDATE host_schedule_runs
					 SET attempts = attempts + 1, next_retry_ms = ?, result_json = ?, updated_ms = ?
					 WHERE run_key = ? AND state = 'reserved'`,
					nowMs + delayMs,
					error === undefined ? null : canonicalJson(error),
					nowMs,
					runKey,
				);
			})
			.pipe(
				Effect.tap(() => Effect.sync(() => hooks?.onWake?.())),
				Effect.asVoid,
			);

	const setDeadline: HostSchedulerService["setDeadline"] = (key, dueAtMs, callback, retryDelayMs) =>
		Effect.sync(() => {
			deadlines.set(key, {
				key,
				token: Symbol(key),
				dueAtMs,
				callback,
				retryDelayMs,
			});
			hooks?.onWake?.();
		});

	const cancelDeadline: HostSchedulerService["cancelDeadline"] = (key) =>
		Effect.sync(() => deadlines.delete(key));

	const onSleepWake: HostSchedulerService["onSleepWake"] = (listener) => {
		sleepListeners.add(listener);
		return () => {
			sleepListeners.delete(listener);
		};
	};

	const tick: HostSchedulerService["tick"] = () =>
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const nowWall = clock.currentTimeMillisUnsafe();
			const nowMono = clock.monotonicTimeNanosUnsafe();

			let sleepWakeDetected: SleepWakeEvent | null = null;
			if (lastWallMs !== undefined && lastMonoNs !== undefined) {
				const wallDelta = nowWall - lastWallMs;
				const monoDelta = Number(nowMono - lastMonoNs) / 1_000_000;
				if (Math.abs(wallDelta - monoDelta) >= SLEEP_WAKE_DRIFT_THRESHOLD_MS) {
					sleepWakeDetected = {
						wallJumpMs: wallDelta,
						monotonicDeltaMs: monoDelta,
						detectedAtMs: nowWall,
					};
				}
			}
			lastWallMs = nowWall;
			lastMonoNs = nowMono;

			if (sleepWakeDetected !== null) {
				for (const listener of [...sleepListeners]) {
					yield* listener(sleepWakeDetected).pipe(Effect.ignore);
				}
			}

			let firedDeadlines = 0;
			const dueDeadlines = [...deadlines.values()].filter((d) => d.dueAtMs <= nowWall);
			for (const entry of dueDeadlines) {
				const current = deadlines.get(entry.key);
				if (!current || current.token !== entry.token) continue;
				deadlines.delete(entry.key);
				firedDeadlines += 1;
				const exit = yield* Effect.exit(entry.callback());
				if (
					exit._tag === "Failure" &&
					entry.retryDelayMs !== undefined &&
					!deadlines.has(entry.key)
				) {
					// invariant(M13/scheduler): re-arm failed keyed deadline only if nothing replaced it during callback execution.
					deadlines.set(entry.key, {
						...entry,
						dueAtMs: nowWall + entry.retryDelayMs,
					});
				}
			}

			const reservedOccurrences = yield* collectDueOccurrences();
			return { firedDeadlines, reservedOccurrences, sleepWakeDetected };
		});

	const startLoop: HostSchedulerService["startLoop"] = (intervalMs = 1_000) =>
		Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					yield* tick().pipe(Effect.ignore);
					yield* Effect.sleep(Duration.millis(intervalMs));
				}),
			),
		);

	return {
		registerSchedule,
		disableSchedule,
		collectDueOccurrences,
		listReservedOccurrences,
		nextWakeAtMs,
		markOccurrenceDone,
		markOccurrenceFailed,
		recordOccurrenceRetry,
		setDeadline,
		cancelDeadline,
		onSleepWake,
		tick,
		startLoop,
	};
}
