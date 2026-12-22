import type { InferenceProfileId } from "@hudson/protocol/ids";
import type { SqlError, SqlTransaction } from "@hudson/shared/sql";
import * as Effect from "effect/Effect";
import {
	computeNextLimitedProbeMs,
	type LimitPhase,
	type LimitPhaseState,
	limitBackoffDelayMs,
	type PersistedProfileLimit,
	type ProbeOutcome,
	toLimitPhaseState,
} from "./governor-cooldown.ts";
import { GovernorError, LIMIT_PROBE_CONFIRMATION_COUNT } from "./types.ts";

export function limitRefusal({
	nextProbeAtMs,
	phase,
	probePriorPhase,
	profileId,
}: PersistedProfileLimit): GovernorError {
	const effective = phase === "probing" ? (probePriorPhase ?? "limited") : phase;
	return new GovernorError({
		code: effective === "limited" ? "profile_limited" : "profile_unavailable",
		message: `Profile ${profileId} is ${effective === "limited" ? "rate or plan limited" : "temporarily unavailable"}`,
		...(nextProbeAtMs !== null ? { retryAtMs: nextProbeAtMs } : {}),
	});
}

export const PROBE_LEASE_TIMEOUT_MS = 30_000;

const GOVERNOR_SCHEMA_V1_STATEMENTS: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS inference_governor_limits (
	profile_id TEXT PRIMARY KEY,
	phase TEXT NOT NULL CHECK (phase IN ('ok', 'limited', 'probing', 'unavailable')),
	code TEXT,
	since_ms INTEGER,
	reset_at_ms INTEGER,
	next_probe_at_ms INTEGER,
	last_probe_at_ms INTEGER,
	last_probe_ok INTEGER CHECK (last_probe_ok IS NULL OR last_probe_ok IN (0, 1)),
	last_manual_probe_at_ms INTEGER,
	probe_attempts INTEGER NOT NULL DEFAULT 0 CHECK (probe_attempts >= 0),
	pending_phase TEXT CHECK (pending_phase IS NULL OR pending_phase IN ('ok', 'limited', 'probing', 'unavailable')),
	pending_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (pending_confirmations >= 0),
	generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
	utilization_pct REAL,
	velocity REAL,
	updated_at_ms INTEGER NOT NULL,
	probe_id TEXT,
	probe_deadline_ms INTEGER,
	probe_prior_phase TEXT CHECK (probe_prior_phase IS NULL OR probe_prior_phase IN ('ok', 'limited', 'unavailable'))
) STRICT, WITHOUT ROWID`,
]);

export function ensureGovernorSchema(tx: SqlTransaction): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		for (const statement of GOVERNOR_SCHEMA_V1_STATEMENTS) {
			yield* tx.run(statement);
		}
		const cols = new Set(
			(yield* tx.all<{ readonly name: string }>(
				"PRAGMA table_info(inference_governor_limits)",
			)).map((c) => c.name),
		);
		if (!cols.has("probe_id")) {
			yield* tx.run("ALTER TABLE inference_governor_limits ADD COLUMN probe_id TEXT");
		}
		if (!cols.has("probe_deadline_ms")) {
			yield* tx.run("ALTER TABLE inference_governor_limits ADD COLUMN probe_deadline_ms INTEGER");
		}
		if (!cols.has("probe_prior_phase")) {
			yield* tx.run("ALTER TABLE inference_governor_limits ADD COLUMN probe_prior_phase TEXT");
		}
	});
}

export interface RawLimitRow {
	readonly profile_id: string;
	readonly phase: LimitPhase;
	readonly code: string | null;
	readonly since_ms: number | null;
	readonly reset_at_ms: number | null;
	readonly next_probe_at_ms: number | null;
	readonly last_probe_at_ms: number | null;
	readonly last_probe_ok: number | null;
	readonly last_manual_probe_at_ms: number | null;
	readonly probe_attempts: number;
	readonly pending_phase: LimitPhase | null;
	readonly pending_confirmations: number;
	readonly generation: number;
	readonly utilization_pct: number | null;
	readonly velocity: number | null;
	readonly updated_at_ms: number;
	readonly probe_id?: string | null;
	readonly probe_deadline_ms?: number | null;
	readonly probe_prior_phase?: "ok" | "limited" | "unavailable" | null;
}

export function defaultProfileLimit(
	profileId: InferenceProfileId,
	nowMs: number,
): PersistedProfileLimit {
	return {
		profileId,
		phase: "ok",
		code: null,
		sinceMs: null,
		resetAtMs: null,
		nextProbeAtMs: null,
		lastProbeAtMs: null,
		lastProbeOk: null,
		lastManualProbeAtMs: null,
		probeAttempts: 0,
		pendingPhase: null,
		pendingConfirmations: 0,
		generation: 0,
		utilizationPct: null,
		velocity: null,
		updatedAtMs: nowMs,
		probeId: null,
		probeDeadlineMs: null,
		probePriorPhase: null,
	};
}

export function mapRawLimitRow(row: RawLimitRow): PersistedProfileLimit {
	return {
		profileId: row.profile_id as InferenceProfileId,
		phase: row.phase,
		code: row.code,
		sinceMs: row.since_ms,
		resetAtMs: row.reset_at_ms,
		nextProbeAtMs: row.next_probe_at_ms,
		lastProbeAtMs: row.last_probe_at_ms,
		lastProbeOk: row.last_probe_ok === null ? null : row.last_probe_ok === 1,
		lastManualProbeAtMs: row.last_manual_probe_at_ms,
		probeAttempts: row.probe_attempts,
		pendingPhase: row.pending_phase,
		pendingConfirmations: row.pending_confirmations,
		generation: row.generation,
		utilizationPct: row.utilization_pct,
		velocity: row.velocity,
		updatedAtMs: row.updated_at_ms,
		probeId: row.probe_id ?? null,
		probeDeadlineMs: row.probe_deadline_ms ?? null,
		probePriorPhase: row.probe_prior_phase ?? null,
	};
}

export function persistProfileLimit(
	tx: SqlTransaction,
	state: PersistedProfileLimit,
): Effect.Effect<void, SqlError> {
	return tx.run(
		`INSERT INTO inference_governor_limits(
			profile_id, phase, code, since_ms, reset_at_ms, next_probe_at_ms, last_probe_at_ms,
			last_probe_ok, last_manual_probe_at_ms, probe_attempts, pending_phase,
			pending_confirmations, generation, utilization_pct, velocity, updated_at_ms,
			probe_id, probe_deadline_ms, probe_prior_phase
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(profile_id) DO UPDATE SET
			phase = excluded.phase,
			code = excluded.code,
			since_ms = excluded.since_ms,
			reset_at_ms = excluded.reset_at_ms,
			next_probe_at_ms = excluded.next_probe_at_ms,
			last_probe_at_ms = excluded.last_probe_at_ms,
			last_probe_ok = excluded.last_probe_ok,
			last_manual_probe_at_ms = excluded.last_manual_probe_at_ms,
			probe_attempts = excluded.probe_attempts,
			pending_phase = excluded.pending_phase,
			pending_confirmations = excluded.pending_confirmations,
			generation = excluded.generation,
			utilization_pct = excluded.utilization_pct,
			velocity = excluded.velocity,
			updated_at_ms = excluded.updated_at_ms,
			probe_id = excluded.probe_id,
			probe_deadline_ms = excluded.probe_deadline_ms,
			probe_prior_phase = excluded.probe_prior_phase`,
		state.profileId,
		state.phase,
		state.code,
		state.sinceMs,
		state.resetAtMs,
		state.nextProbeAtMs,
		state.lastProbeAtMs,
		state.lastProbeOk === null ? null : state.lastProbeOk ? 1 : 0,
		state.lastManualProbeAtMs,
		state.probeAttempts,
		state.pendingPhase,
		state.pendingConfirmations,
		state.generation,
		state.utilizationPct,
		state.velocity,
		state.updatedAtMs,
		state.probeId ?? null,
		state.probeDeadlineMs ?? null,
		state.probePriorPhase ?? null,
	);
}

export interface ProbeLeaseRequest {
	readonly profileId: InferenceProfileId;
	readonly manual?: boolean;
	readonly expectedGeneration?: number;
}

interface ProbeSettlementResult {
	readonly applied: boolean;
	readonly phase: LimitPhase;
	readonly phaseState: LimitPhaseState;
	readonly generation: number;
	readonly retryAtMs?: number;
	readonly cooldownUntilMs?: number;
}

export interface ProbeLease {
	readonly probeId: string;
	readonly profileId: InferenceProfileId;
	readonly deadlineMs: number;
	readonly generation: number;
	readonly settle: (outcome: ProbeOutcome) => Effect.Effect<ProbeSettlementResult>;
}

export function computeProbeSettlement(input: {
	readonly current: PersistedProfileLimit;
	readonly probeId: string;
	readonly manual: boolean;
	readonly outcome: ProbeOutcome;
	readonly nowMs: number;
	readonly hostId?: string;
}): {
	readonly next?: PersistedProfileLimit;
	readonly result: ProbeSettlementResult;
	readonly emitAlert: boolean;
	readonly armRecovery: boolean;
	readonly wake: boolean;
} {
	const { current, probeId, manual, outcome, nowMs, hostId } = input;
	const basePhase: "ok" | "limited" | "unavailable" =
		current.phase === "probing" ? (current.probePriorPhase ?? "limited") : current.phase;

	if (current.phase === "probing" && current.probeId !== probeId) {
		return {
			result: {
				applied: false,
				phase: current.phase,
				phaseState: toLimitPhaseState(current, nowMs),
				generation: current.generation,
				...(current.nextProbeAtMs !== null ? { retryAtMs: current.nextProbeAtMs } : {}),
			},
			emitAlert: false,
			armRecovery: false,
			wake: false,
		};
	}

	if (outcome._tag === "Aborted") {
		const restored: PersistedProfileLimit = {
			...current,
			phase: basePhase,
			probeId: null,
			probeDeadlineMs: null,
			probePriorPhase: null,
			nextProbeAtMs:
				basePhase === "ok" ? null : (current.nextProbeAtMs ?? nowMs + limitBackoffDelayMs(0)),
			updatedAtMs: nowMs,
		};
		return {
			next: restored,
			result: {
				applied: false,
				phase: restored.phase,
				phaseState: toLimitPhaseState(restored, nowMs),
				generation: restored.generation,
				...(restored.nextProbeAtMs !== null ? { retryAtMs: restored.nextProbeAtMs } : {}),
			},
			emitAlert: false,
			armRecovery: false,
			wake: false,
		};
	}

	const kind: "ok" | "limited" | "unavailable" =
		outcome._tag === "Recovered"
			? "ok"
			: outcome._tag === "StillLimited"
				? "limited"
				: "unavailable";
	const manualStamp = manual ? nowMs : current.lastManualProbeAtMs;
	const outcomeReset = outcome._tag === "StillLimited" ? outcome.resetAtMs : undefined;
	const outcomeRetry =
		outcome._tag === "StillLimited" || outcome._tag === "Unavailable"
			? outcome.retryAfterMs
			: undefined;
	const outcomeCode =
		outcome._tag === "StillLimited" || outcome._tag === "Unavailable" ? outcome.code : undefined;

	const probeMs = (
		resetAtMs: number | null,
		retryAfterMs: number | undefined,
		limitKind: "rate_limited" | "plan_limited",
		attempts: number,
	) =>
		computeNextLimitedProbeMs({
			nowMs,
			resetAtMs,
			...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
			kind: limitKind,
			probeAttempts: attempts,
			...(hostId !== undefined ? { hostId } : {}),
			profileId: current.profileId,
		});

	if (kind === basePhase) {
		if (kind === "ok") {
			const next: PersistedProfileLimit = {
				...current,
				phase: "ok",
				probeId: null,
				probeDeadlineMs: null,
				probePriorPhase: null,
				lastManualProbeAtMs: manualStamp,
				lastProbeAtMs: nowMs,
				lastProbeOk: true,
				pendingPhase: null,
				pendingConfirmations: 0,
				updatedAtMs: nowMs,
			};
			return {
				next,
				result: {
					applied: true,
					phase: next.phase,
					phaseState: toLimitPhaseState(next, nowMs),
					generation: next.generation,
				},
				emitAlert: false,
				armRecovery: false,
				wake: false,
			};
		}
		const nextAttempts = current.probeAttempts + 1;
		const resetAtMs = outcomeReset ?? current.resetAtMs;
		const nextProbeAtMs =
			kind === "limited"
				? probeMs(
						resetAtMs,
						outcomeRetry,
						current.code === "rate_limited" ? "rate_limited" : "plan_limited",
						nextAttempts,
					)
				: nowMs + limitBackoffDelayMs(nextAttempts);
		const next: PersistedProfileLimit = {
			...current,
			phase: basePhase,
			probeId: null,
			probeDeadlineMs: null,
			probePriorPhase: null,
			lastManualProbeAtMs: manualStamp,
			lastProbeAtMs: nowMs,
			lastProbeOk: false,
			probeAttempts: nextAttempts,
			resetAtMs,
			nextProbeAtMs,
			pendingPhase: null,
			pendingConfirmations: 0,
			updatedAtMs: nowMs,
		};
		return {
			next,
			result: {
				applied: true,
				phase: next.phase,
				phaseState: toLimitPhaseState(next, nowMs),
				generation: next.generation,
				retryAtMs: nextProbeAtMs,
			},
			emitAlert: true,
			armRecovery: false,
			wake: false,
		};
	}

	const nextConfirmations = current.pendingPhase === kind ? current.pendingConfirmations + 1 : 1;
	if (nextConfirmations < LIMIT_PROBE_CONFIRMATION_COUNT) {
		const next: PersistedProfileLimit = {
			...current,
			phase: basePhase,
			probeId: null,
			probeDeadlineMs: null,
			probePriorPhase: null,
			lastManualProbeAtMs: manualStamp,
			lastProbeAtMs: nowMs,
			lastProbeOk: kind === "ok",
			pendingPhase: kind,
			pendingConfirmations: nextConfirmations,
			updatedAtMs: nowMs,
		};
		return {
			next,
			result: {
				applied: false,
				phase: next.phase,
				phaseState: toLimitPhaseState(next, nowMs),
				generation: next.generation,
				...(next.nextProbeAtMs !== null ? { retryAtMs: next.nextProbeAtMs } : {}),
			},
			emitAlert: false,
			armRecovery: false,
			wake: false,
		};
	}

	const resetAtMs = kind === "limited" ? (outcomeReset ?? null) : null;
	const nextProbeAtMs =
		kind === "ok"
			? null
			: kind === "limited"
				? probeMs(
						resetAtMs,
						outcomeRetry,
						outcomeCode === "rate_limited" ? "rate_limited" : "plan_limited",
						0,
					)
				: nowMs + limitBackoffDelayMs(0);
	const next: PersistedProfileLimit = {
		...current,
		phase: kind,
		probeId: null,
		probeDeadlineMs: null,
		probePriorPhase: null,
		code: kind === "ok" ? null : (outcomeCode ?? kind),
		sinceMs: nowMs,
		resetAtMs,
		nextProbeAtMs,
		lastProbeAtMs: nowMs,
		lastProbeOk: kind === "ok",
		lastManualProbeAtMs: manualStamp,
		probeAttempts: 0,
		pendingPhase: null,
		pendingConfirmations: 0,
		generation: current.generation + 1,
		updatedAtMs: nowMs,
	};
	return {
		next,
		result: {
			applied: true,
			phase: next.phase,
			phaseState: toLimitPhaseState(next, nowMs),
			generation: next.generation,
			...(nextProbeAtMs !== null ? { retryAtMs: nextProbeAtMs } : {}),
		},
		emitAlert: true,
		armRecovery: kind === "ok" && basePhase !== "ok",
		wake: true,
	};
}
