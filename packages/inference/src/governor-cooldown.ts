import { sha256 } from "@hudson/protocol/crypto";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import {
	LIMIT_BACKOFF_STEPS_MS,
	LIMIT_PROBE_CONFIRMATION_COUNT,
	LIMIT_RESET_GRACE_MS,
} from "./types.ts";

const MAX_RESET_WINDOW_MS = 7 * 86_400_000;
const MAX_PLAN_LIMITED_BACKOFF_MS = 8 * 3_600_000;
const PLAN_LIMITED_BASE_BACKOFF_MS = 60_000;
const RATE_LIMITED_BASE_BACKOFF_MS = 5_000;
const LIMITED_PROBE_INTERVAL_MS = 10 * 60_000;
const RECOVERY_PROBE_PACE_MS = 250;
const RESET_JITTER_MAX_MS = 30_000;

const textEncoder = new TextEncoder();

export type LimitPhase = "ok" | "limited" | "probing" | "unavailable";

export type LimitPhaseState =
	| { readonly _tag: "Ok" }
	| {
			readonly _tag: "Limited";
			readonly resetAtMs: number | null;
			readonly nextProbeAtMs: number;
	  }
	| {
			readonly _tag: "Probing";
			readonly probeId: string;
			readonly deadlineMs: number;
			readonly priorPhase: "ok" | "limited" | "unavailable";
	  }
	| {
			readonly _tag: "Unavailable";
			readonly nextProbeAtMs: number;
			readonly attempts: number;
	  };

export type ProbeOutcome =
	| { readonly _tag: "Recovered" }
	| {
			readonly _tag: "StillLimited";
			readonly resetAtMs?: number;
			readonly retryAfterMs?: number;
			readonly code?: string;
	  }
	| {
			readonly _tag: "Unavailable";
			readonly retryAfterMs?: number;
			readonly code?: string;
	  }
	| { readonly _tag: "Aborted" };

export interface PersistedProfileLimit {
	readonly profileId: InferenceProfileId;
	readonly phase: LimitPhase;
	readonly code: string | null;
	readonly sinceMs: number | null;
	readonly resetAtMs: number | null;
	readonly nextProbeAtMs: number | null;
	readonly lastProbeAtMs: number | null;
	readonly lastProbeOk: boolean | null;
	readonly lastManualProbeAtMs: number | null;
	readonly probeAttempts: number;
	readonly pendingPhase: LimitPhase | null;
	readonly pendingConfirmations: number;
	readonly generation: number;
	readonly utilizationPct: number | null;
	readonly velocity: number | null;
	readonly updatedAtMs: number;
	readonly probeId?: string | null;
	readonly probeDeadlineMs?: number | null;
	readonly probePriorPhase?: "ok" | "limited" | "unavailable" | null;
}

export function toLimitPhaseState(row: PersistedProfileLimit, nowMs: number): LimitPhaseState {
	if (row.phase === "ok") return { _tag: "Ok" };
	if (row.phase === "probing" && row.probeId != null && (row.probeDeadlineMs ?? 0) > nowMs) {
		return {
			_tag: "Probing",
			probeId: row.probeId,
			deadlineMs: row.probeDeadlineMs ?? nowMs,
			priorPhase: row.probePriorPhase ?? "limited",
		};
	}
	const effective = row.phase === "probing" ? (row.probePriorPhase ?? "limited") : row.phase;
	if (effective === "ok") return { _tag: "Ok" };
	if (effective === "unavailable") {
		return {
			_tag: "Unavailable",
			nextProbeAtMs: row.nextProbeAtMs ?? nowMs,
			attempts: row.probeAttempts,
		};
	}
	return {
		_tag: "Limited",
		resetAtMs: row.resetAtMs,
		nextProbeAtMs: row.nextProbeAtMs ?? nowMs,
	};
}

export function isLimitProbeDue(row: PersistedProfileLimit, nowMs: number): boolean {
	const state = toLimitPhaseState(row, nowMs);
	switch (state._tag) {
		case "Ok":
		case "Probing":
			return false;
		case "Limited":
		case "Unavailable":
			return state.nextProbeAtMs <= nowMs;
	}
}

interface LimitedProbeDelayInput {
	readonly nowMs: number;
	readonly resetAtMs: number | null;
	readonly retryAfterMs?: number;
	readonly kind?: "rate_limited" | "plan_limited";
	readonly probeAttempts?: number;
	readonly hostId?: string;
	readonly profileId?: string;
}

interface WaveCheckState {
	readonly phase: LimitPhase;
	readonly generation: number;
	readonly nextProbeAtMs: number | null;
}

export interface LimitStreakAlert {
	readonly profileId: InferenceProfileId;
	readonly phase: LimitPhase;
	readonly code: string | null;
	readonly sinceMs: number;
	readonly nextProbeAtMs: number | null;
	readonly resetAtMs: number | null;
}

interface LimitSignalInput {
	readonly profileId: InferenceProfileId;
	readonly kind: "rate_limited" | "plan_limited" | "unavailable" | "recovered";
	readonly retryAfterMs?: number;
	readonly resetAtMs?: number;
	readonly utilization?: number;
	readonly velocity?: number;
	readonly generation?: number;
	readonly attemptGeneration?: number;
}

export function normalizeUtilizationPercent(utilization: number): number {
	if (!Number.isFinite(utilization) || utilization < 0) return 0;
	return utilization <= 1 ? utilization * 100 : utilization;
}

export function limitBackoffDelayMs(attemptIndex: number): number {
	const clamped = Math.max(
		0,
		Math.min(Math.floor(attemptIndex), LIMIT_BACKOFF_STEPS_MS.length - 1),
	);
	return LIMIT_BACKOFF_STEPS_MS[clamped] ?? 900_000;
}

function governorPhaseJitterFraction(hostId: string, profileId: string): number {
	const digest = sha256(
		textEncoder.encode(`hudson/governor-phase-jitter/v1\0${hostId}\0${profileId}`),
	);
	const u32 =
		(((digest[0] ?? 0) << 24) |
			((digest[1] ?? 0) << 16) |
			((digest[2] ?? 0) << 8) |
			(digest[3] ?? 0)) >>>
		0;
	return u32 / 0x1_0000_0000;
}

export function computeNextLimitedProbeMs(input: LimitedProbeDelayInput): number {
	const {
		nowMs,
		resetAtMs,
		retryAfterMs,
		kind,
		probeAttempts = 0,
		hostId = "local",
		profileId = "",
	} = input;
	const jitterFraction = governorPhaseJitterFraction(hostId, profileId);

	if (resetAtMs !== null && Number.isFinite(resetAtMs)) {
		const cappedResetAtMs = Math.min(resetAtMs, nowMs + MAX_RESET_WINDOW_MS);
		const jitterMs = Math.round(jitterFraction * RESET_JITTER_MAX_MS);
		const withGrace = cappedResetAtMs + LIMIT_RESET_GRACE_MS + jitterMs;
		return Math.max(nowMs + LIMIT_RESET_GRACE_MS + jitterMs, withGrace);
	}

	if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
		const bounded = Math.min(retryAfterMs, MAX_RESET_WINDOW_MS);
		const jitterMs = Math.round(jitterFraction * Math.min(bounded * 0.1, RESET_JITTER_MAX_MS));
		return nowMs + bounded + jitterMs;
	}

	const attempt = Math.max(0, Math.floor(probeAttempts));
	if (kind === "plan_limited") {
		const rawDelay = Math.min(
			MAX_PLAN_LIMITED_BACKOFF_MS,
			PLAN_LIMITED_BASE_BACKOFF_MS * 2 ** Math.min(attempt, 16),
		);
		const jitterMs = Math.round(jitterFraction * Math.min(rawDelay * 0.1, RESET_JITTER_MAX_MS));
		return nowMs + Math.min(MAX_PLAN_LIMITED_BACKOFF_MS, rawDelay + jitterMs);
	}

	const rawDelay = Math.min(
		LIMITED_PROBE_INTERVAL_MS,
		RATE_LIMITED_BASE_BACKOFF_MS * 2 ** Math.min(attempt, 12),
	);
	const jitterMs = Math.round(jitterFraction * Math.min(rawDelay * 0.1, 5_000));
	return nowMs + Math.min(LIMITED_PROBE_INTERVAL_MS, rawDelay + jitterMs);
}

function isSameLimitWave(
	current: WaveCheckState,
	attemptGeneration: number | undefined,
	nowMs: number,
): boolean {
	return (
		attemptGeneration !== undefined &&
		attemptGeneration !== current.generation &&
		current.phase !== "ok" &&
		current.phase !== "probing" &&
		current.nextProbeAtMs !== null &&
		current.nextProbeAtMs > nowMs
	);
}

export function applyLimitSignalTransition(input: {
	readonly current: PersistedProfileLimit;
	readonly signal: LimitSignalInput;
	readonly nowMs: number;
	readonly hostId?: string;
}): {
	readonly next?: PersistedProfileLimit;
	readonly wake: boolean;
	readonly notifyAlert: boolean;
	readonly armRecovery: boolean;
} {
	const { current, signal, nowMs, hostId } = input;
	const effectivePhase =
		current.phase === "probing" ? (current.probePriorPhase ?? "limited") : current.phase;
	const utilizationPct =
		signal.utilization !== undefined
			? normalizeUtilizationPercent(signal.utilization)
			: current.utilizationPct;
	const velocity = signal.velocity !== undefined ? signal.velocity : current.velocity;
	const common = { utilizationPct, velocity, updatedAtMs: nowMs };
	const clearProbe = { probeId: null, probeDeadlineMs: null, probePriorPhase: null } as const;

	if (signal.kind === "rate_limited" || signal.kind === "plan_limited") {
		if (isSameLimitWave(current, signal.attemptGeneration, nowMs)) {
			const resetAtMs =
				signal.resetAtMs !== undefined &&
				(current.resetAtMs === null || signal.resetAtMs > current.resetAtMs)
					? signal.resetAtMs
					: current.resetAtMs;
			const candidate =
				signal.resetAtMs !== undefined || signal.retryAfterMs !== undefined
					? computeNextLimitedProbeMs({
							nowMs,
							resetAtMs,
							...(signal.retryAfterMs !== undefined ? { retryAfterMs: signal.retryAfterMs } : {}),
							kind: signal.kind,
							probeAttempts: current.probeAttempts,
							...(hostId !== undefined ? { hostId } : {}),
							profileId: signal.profileId,
						})
					: null;
			const nextProbeAtMs =
				candidate !== null && (current.nextProbeAtMs === null || candidate > current.nextProbeAtMs)
					? candidate
					: current.nextProbeAtMs;
			const changed =
				nextProbeAtMs !== current.nextProbeAtMs ||
				resetAtMs !== current.resetAtMs ||
				utilizationPct !== current.utilizationPct ||
				velocity !== current.velocity;
			return {
				...(changed ? { next: { ...current, resetAtMs, nextProbeAtMs, ...common } } : {}),
				wake: false,
				notifyAlert: false,
				armRecovery: false,
			};
		}
		const probeAttempts = effectivePhase === "limited" ? current.probeAttempts + 1 : 0;
		const resetAtMs = signal.resetAtMs ?? current.resetAtMs;
		const nextProbeAtMs = computeNextLimitedProbeMs({
			nowMs,
			resetAtMs,
			...(signal.retryAfterMs !== undefined ? { retryAfterMs: signal.retryAfterMs } : {}),
			kind: signal.kind,
			probeAttempts,
			...(hostId !== undefined ? { hostId } : {}),
			profileId: signal.profileId,
		});
		return {
			next: {
				...current,
				phase: "limited",
				code: signal.kind,
				sinceMs: effectivePhase === "limited" && current.sinceMs !== null ? current.sinceMs : nowMs,
				resetAtMs,
				nextProbeAtMs,
				probeAttempts,
				pendingPhase: null,
				pendingConfirmations: 0,
				generation: current.generation + 1,
				...clearProbe,
				...common,
			},
			wake: true,
			notifyAlert: true,
			armRecovery: false,
		};
	}

	if (signal.kind === "unavailable") {
		if (effectivePhase === "limited") {
			return {
				next: {
					...current,
					phase: "limited",
					...clearProbe,
					...common,
				},
				wake: false,
				notifyAlert: false,
				armRecovery: false,
			};
		}
		if (isSameLimitWave(current, signal.attemptGeneration, nowMs)) {
			return { wake: false, notifyAlert: false, armRecovery: false };
		}
		if (effectivePhase === "ok") {
			const pendingConfirmations =
				current.pendingPhase === "unavailable" ? current.pendingConfirmations + 1 : 1;
			if (pendingConfirmations < LIMIT_PROBE_CONFIRMATION_COUNT) {
				return {
					next: {
						...current,
						phase: "ok",
						pendingPhase: "unavailable",
						pendingConfirmations,
						...clearProbe,
						...common,
					},
					wake: false,
					notifyAlert: false,
					armRecovery: false,
				};
			}
			return {
				next: {
					...current,
					phase: "unavailable",
					code: "unavailable",
					sinceMs: nowMs,
					resetAtMs: null,
					nextProbeAtMs: nowMs + limitBackoffDelayMs(0),
					probeAttempts: 0,
					pendingPhase: null,
					pendingConfirmations: 0,
					generation: current.generation + 1,
					...clearProbe,
					...common,
				},
				wake: true,
				notifyAlert: true,
				armRecovery: false,
			};
		}
		const probeAttempts = current.probeAttempts + 1;
		return {
			next: {
				...current,
				phase: "unavailable",
				probeAttempts,
				nextProbeAtMs: nowMs + limitBackoffDelayMs(probeAttempts),
				lastProbeAtMs: nowMs,
				lastProbeOk: false,
				...clearProbe,
				...common,
			},
			wake: false,
			notifyAlert: true,
			armRecovery: false,
		};
	}

	return {
		next: {
			...current,
			phase: "ok",
			code: null,
			sinceMs: effectivePhase === "ok" ? current.sinceMs : nowMs,
			resetAtMs: null,
			nextProbeAtMs: null,
			lastProbeAtMs: nowMs,
			lastProbeOk: true,
			probeAttempts: 0,
			pendingPhase: null,
			pendingConfirmations: 0,
			generation: effectivePhase === "ok" ? current.generation : current.generation + 1,
			...clearProbe,
			...common,
		},
		wake: true,
		notifyAlert: true,
		armRecovery: effectivePhase !== "ok",
	};
}

export function makeStreakAlertTracker() {
	const lastSent = new Map<
		InferenceProfileId,
		{
			readonly phase: "limited" | "unavailable";
			readonly code: string | null;
			readonly sinceMs: number;
		}
	>();
	const shouldEmit = (alert: LimitStreakAlert): boolean => {
		if (alert.phase === "ok" || alert.phase === "probing") {
			return alert.phase === "ok" ? lastSent.delete(alert.profileId) : false;
		}
		const prev = lastSent.get(alert.profileId);
		if (
			prev &&
			prev.phase === alert.phase &&
			prev.code === alert.code &&
			prev.sinceMs === alert.sinceMs
		) {
			return false;
		}
		lastSent.set(alert.profileId, { phase: alert.phase, code: alert.code, sinceMs: alert.sinceMs });
		return true;
	};
	return { shouldEmit };
}

export function makeRecoveryPaceTracker() {
	const armedUntil = new Map<InferenceProfileId, number>();
	const arm = (profileId: InferenceProfileId, readyAtMs: number): void => {
		armedUntil.set(profileId, readyAtMs);
	};
	const isArmed = (profileId: InferenceProfileId): boolean => armedUntil.has(profileId);
	const check = (
		profileId: InferenceProfileId,
		nowMs: number,
	): { readonly allowed: boolean; readonly waitMs: number } => {
		const untilMs = armedUntil.get(profileId);
		return untilMs === undefined || nowMs >= untilMs
			? { allowed: true, waitMs: 0 }
			: { allowed: false, waitMs: untilMs - nowMs };
	};
	const markGranted = (profileId: InferenceProfileId, nowMs: number): void => {
		armedUntil.set(profileId, nowMs + RECOVERY_PROBE_PACE_MS);
	};
	const clearIfIdle = (profileId: InferenceProfileId, nowMs: number, queueEmpty: boolean): void => {
		if (!queueEmpty) return;
		const untilMs = armedUntil.get(profileId);
		if (untilMs !== undefined && nowMs >= untilMs) armedUntil.delete(profileId);
	};
	const nextDelayMs = (
		nowMs: number,
		queuedProfiles: ReadonlyMap<InferenceProfileId, readonly { readonly cancelled: boolean }[]>,
	): number | undefined => {
		let earliest: number | undefined;
		for (const [profileId, untilMs] of armedUntil) {
			const queue = queuedProfiles.get(profileId);
			if (!queue?.some((w) => !w.cancelled)) continue;
			if (untilMs > nowMs) {
				const delta = untilMs - nowMs;
				if (earliest === undefined || delta < earliest) earliest = delta;
			}
		}
		return earliest;
	};
	return { arm, isArmed, check, markGranted, clearIfIdle, nextDelayMs };
}
