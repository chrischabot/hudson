import type { EventTargetId, WakeBatchClass } from "@hudson/events/ids";
import {
	createWakeSequenceAllocator,
	defaultWakePolicy,
	MAX_ADAPTIVE_WAKE_INTERVAL_MS,
	type PersistedWakeTargetState,
	TargetWakeStateMachine,
} from "@hudson/events/wake";
import type { ThreadId } from "@hudson/protocol/ids";
import type { StoreError } from "@hudson/store/errors";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import type * as Effect from "effect/Effect";

export interface WakeAccumulationSnapshot {
	readonly openBatches: number;
	readonly heldRows: number;
	readonly pendingLedgerRows: number;
}

const PILE = 200;
const PACE_MS = 1_000;
const FALLBACK_THREAD_ID = "thr_01J9MANT000000000000000000" as ThreadId;

interface StoredWakeTargetState extends PersistedWakeTargetState {
	readonly lastPacedAt: number | null;
}

function ensureWakeTargetStateTableSync(tx: SqliteSyncTx): void {
	tx.exec(
		`CREATE TABLE IF NOT EXISTS wake_target_state (
			target_id TEXT PRIMARY KEY,
			current_interval_ms INTEGER NOT NULL,
			idle_streak INTEGER NOT NULL DEFAULT 0,
			last_wake_at INTEGER,
			next_check_at INTEGER,
			last_paced_at INTEGER,
			updated_at INTEGER NOT NULL
		) STRICT`,
	);
}

function hasWakeTargetStateTableSync(tx: SqliteReadSyncTx): boolean {
	return (
		tx.get<{ readonly present: number }>(
			"SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'wake_target_state'",
		) !== undefined
	);
}

export function readWakeTargetStateSync(
	tx: SqliteReadSyncTx,
	targetId: string,
	defaultIntervalMs: number,
): StoredWakeTargetState {
	if (!hasWakeTargetStateTableSync(tx)) {
		return {
			currentIntervalMs: defaultIntervalMs,
			idleStreak: 0,
			lastWakeAt: null,
			nextCheckAt: null,
			lastPacedAt: null,
		};
	}
	const row = tx.get<{
		readonly current_interval_ms: number;
		readonly idle_streak: number;
		readonly last_wake_at: number | null;
		readonly next_check_at: number | null;
		readonly last_paced_at: number | null;
	}>(
		"SELECT current_interval_ms, idle_streak, last_wake_at, next_check_at, last_paced_at FROM wake_target_state WHERE target_id = ?",
		targetId,
	);
	if (!row) {
		return {
			currentIntervalMs: defaultIntervalMs,
			idleStreak: 0,
			lastWakeAt: null,
			nextCheckAt: null,
			lastPacedAt: null,
		};
	}
	return {
		currentIntervalMs: Math.max(defaultIntervalMs, row.current_interval_ms),
		idleStreak: Math.max(0, row.idle_streak),
		lastWakeAt: row.last_wake_at,
		nextCheckAt: row.next_check_at,
		lastPacedAt: row.last_paced_at,
	};
}

function writeWakeTargetStateSync(
	tx: SqliteSyncTx,
	targetId: string,
	state: PersistedWakeTargetState,
	nowMs: number,
	lastPacedAt?: number | null,
): void {
	ensureWakeTargetStateTableSync(tx);
	tx.run(
		`INSERT INTO wake_target_state(
			target_id, current_interval_ms, idle_streak, last_wake_at, next_check_at, last_paced_at, updated_at
		) VALUES(?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(target_id) DO UPDATE SET
			current_interval_ms = excluded.current_interval_ms,
			idle_streak = excluded.idle_streak,
			last_wake_at = COALESCE(excluded.last_wake_at, wake_target_state.last_wake_at),
			next_check_at = excluded.next_check_at,
			last_paced_at = COALESCE(excluded.last_paced_at, wake_target_state.last_paced_at),
			updated_at = excluded.updated_at`,
		targetId,
		state.currentIntervalMs,
		state.idleStreak,
		state.lastWakeAt,
		state.nextCheckAt,
		lastPacedAt ?? null,
		nowMs,
	);
}

export function driveTargetWakeMachineSync(
	tx: SqliteSyncTx,
	input: {
		readonly targetId: string;
		readonly account: boolean;
		readonly timezone?: string;
		readonly baseIntervalMs?: number;
		readonly maxIntervalMs?: number;
		readonly idleBatchesBeforeBackoff?: number;
		readonly nowMs: number;
		readonly outcome:
			| { readonly kind: "claim" }
			| {
					readonly kind: "idle_tick";
					readonly acted: boolean;
					readonly wakeClass?: WakeBatchClass;
					readonly expedited?: boolean;
			  }
			| { readonly kind: "tool_call" };
	},
): PersistedWakeTargetState {
	const base = defaultWakePolicy(input.account ? "chief" : "manager", input.timezone ?? "UTC");
	const baseIntervalMs =
		input.baseIntervalMs !== undefined
			? Math.min(86_400_000, Math.max(30_000, Math.trunc(input.baseIntervalMs)))
			: base.baseIntervalMs;
	const maxCap = Math.max(
		baseIntervalMs,
		Math.min(
			MAX_ADAPTIVE_WAKE_INTERVAL_MS,
			Math.trunc(input.maxIntervalMs ?? MAX_ADAPTIVE_WAKE_INTERVAL_MS),
		),
	);
	const policy = {
		...base,
		baseIntervalMs,
		coalesceWindowMs: Math.min(base.coalesceWindowMs, baseIntervalMs),
		maxIntervalMs: maxCap,
		offHoursMaxIntervalMs: maxCap,
		adaptive: {
			backoffFactor: 2 as const,
			idleBatchesBeforeBackoff: Math.max(
				1,
				input.idleBatchesBeforeBackoff ?? base.adaptive.idleBatchesBeforeBackoff,
			),
		},
	};
	const prior = readWakeTargetStateSync(tx, input.targetId, policy.baseIntervalMs);
	const machine = new TargetWakeStateMachine({
		targetId: (input.targetId === "account" ? "account" : input.targetId) as EventTargetId,
		threadId: FALLBACK_THREAD_ID,
		policy,
		sequence: createWakeSequenceAllocator(0),
		initialState: prior,
	});
	let nextState: PersistedWakeTargetState;
	switch (input.outcome.kind) {
		case "tool_call":
			nextState = machine.onToolCall(input.nowMs);
			break;
		case "idle_tick":
			nextState = machine.advanceAdaptiveIdle(input.outcome.acted, input.nowMs, {
				...(input.outcome.wakeClass !== undefined ? { wakeClass: input.outcome.wakeClass } : {}),
				...(input.outcome.expedited !== undefined ? { expedited: input.outcome.expedited } : {}),
				maxCapMs: maxCap,
			});
			break;
		case "claim":
			nextState = {
				currentIntervalMs: prior.currentIntervalMs,
				idleStreak: prior.idleStreak,
				lastWakeAt: input.nowMs,
				nextCheckAt: input.nowMs + prior.currentIntervalMs,
			};
			break;
	}
	writeWakeTargetStateSync(tx, input.targetId, nextState, input.nowMs, prior.lastPacedAt);
	return nextState;
}

function isWritableTx(tx: SqliteReadSyncTx): tx is SqliteSyncTx {
	return (
		"run" in tx && typeof tx.run === "function" && "exec" in tx && typeof tx.exec === "function"
	);
}

// invariant(mission-control-journeys): reading the whole pile for every message makes a torrent slower with each one that waits. A large pile is looked at once a second, and an emergency at once.
export function wakesWorthReading(tx: SqliteReadSyncTx, targetId: string, now: number): boolean {
	const held = tx.all<{ kind: string }>(
		"SELECT kind FROM wake_items WHERE target_id=? AND state='held' ORDER BY seq DESC LIMIT ?",
		targetId,
		PILE,
	);
	if (held.length < PILE) return held.length > 0;
	const state = readWakeTargetStateSync(tx, targetId, 300_000);
	const since = now - (state.lastPacedAt ?? 0);
	if (since >= 0 && since < PACE_MS && held[0]?.kind !== "emergency") return false;
	if (isWritableTx(tx)) {
		writeWakeTargetStateSync(tx, targetId, state, now, now);
	}
	return true;
}

export function settleWakeBatchSync(
	tx: SqliteSyncTx,
	batchId: string,
	state: "done" | "stopped",
	nowMs: number,
	acted: boolean,
): boolean {
	const existing = tx.get<{ readonly target_id: string; readonly wake_class: WakeBatchClass }>(
		"SELECT target_id, wake_class FROM wake_batches WHERE batch_id = ?",
		batchId,
	);
	const res = tx.run(
		"UPDATE wake_batches SET state = ?, delivery_count = delivery_count + 1, updated_at = ? WHERE batch_id = ?",
		state,
		nowMs,
		batchId,
	);
	if (res.changes > 0) {
		tx.run("UPDATE wake_items SET state = ? WHERE batch_id = ?", state, batchId);
		tx.run("UPDATE wake_ledger SET state = ?, updated_at = ? WHERE id = ?", state, nowMs, batchId);
		if (existing) {
			driveTargetWakeMachineSync(tx, {
				targetId: existing.target_id,
				account: existing.target_id === "account",
				nowMs,
				outcome: { kind: "idle_tick", acted, wakeClass: existing.wake_class },
			});
		}
	}
	return res.changes > 0;
}

export function resolveQuietWakeGroupsSync(
	tx: SqliteSyncTx,
	targetId: EventTargetId,
	nowMs: number,
	inactiveResolveMs: number,
): number {
	const cutoff = nowMs - inactiveResolveMs;
	return tx.run(
		"UPDATE event_groups SET state = 'resolved' WHERE target_id = ? AND state = 'open' AND unseen_count = 0 AND last_activity_at <= ? AND NOT EXISTS(SELECT 1 FROM wake_items w JOIN ingested_events e USING(seq) WHERE e.group_id=event_groups.group_id AND w.state='held')",
		targetId,
		cutoff,
	).changes;
}

export function resolveClaimWakeInputsSync<
	P extends {
		readonly baseIntervalMs: number;
		readonly maxIntervalMs: number;
		readonly offHoursMaxIntervalMs: number;
	},
>(
	tx: SqliteSyncTx,
	input: {
		readonly targetId: string;
		readonly policy: P;
		readonly idleMs: number;
		readonly publish: boolean;
	},
): {
	readonly policy: P;
	readonly state: {
		readonly currentIntervalMs: number;
		readonly lastWakeAt: number | null;
		readonly nextCheckAt: number | null;
		readonly idleStreak: number;
	};
} {
	const targetState = readWakeTargetStateSync(tx, input.targetId, input.policy.baseIntervalMs);
	const lastBatchAt = input.publish
		? (tx.get<{ last: number | null }>(
				"SELECT max(created_at) AS last FROM wake_batches WHERE target_id=? AND wake_class='routine'",
				input.targetId,
			)?.last ?? null)
		: null;
	return {
		policy: {
			...input.policy,
			maxIntervalMs:
				targetState.idleStreak > 0
					? Math.min(
							MAX_ADAPTIVE_WAKE_INTERVAL_MS,
							Math.max(input.idleMs, targetState.currentIntervalMs),
						)
					: input.idleMs,
			...(targetState.idleStreak > 0
				? { offHoursMaxIntervalMs: MAX_ADAPTIVE_WAKE_INTERVAL_MS }
				: {}),
			...(input.publish ? {} : { coalesceWindowMs: 0, expediteMs: 0, digestMaxWaitMs: 0 }),
		},
		state: {
			currentIntervalMs: targetState.currentIntervalMs,
			lastWakeAt: input.publish ? (lastBatchAt ?? targetState.lastWakeAt) : null,
			nextCheckAt: targetState.idleStreak > 0 ? targetState.nextCheckAt : null,
			idleStreak: targetState.idleStreak,
		},
	};
}

export function inspectWakeAccumulation(
	conn: SqliteConnection,
	targetId: string,
): Effect.Effect<WakeAccumulationSnapshot, StoreError> {
	return conn.readQueryOnly((tx) => {
		const openBatches =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_batches WHERE target_id = ? AND state NOT IN ('done', 'stopped')",
				targetId,
			)?.cnt ?? 0;
		const heldRows =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_items WHERE target_id = ? AND state = 'held'",
				targetId,
			)?.cnt ?? 0;
		const pendingLedgerRows =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_ledger WHERE target_id = ? AND state = 'pending'",
				targetId,
			)?.cnt ?? 0;
		return { openBatches, heldRows, pendingLedgerRows };
	});
}
