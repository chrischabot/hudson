import type { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import type { SqlError, SqlExecutor, SqlTransaction } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import {
	BACKGROUND_CONSENT_TEXT_VERSION,
	GovernorError,
	LIMIT_BACKOFF_STEPS_MS,
	LIMIT_PROBE_CONFIRMATION_COUNT,
	LIMIT_RESET_GRACE_MS,
	PLAN_IDLE_EXPIRY_MS,
	type PlanGovernorService,
	type PlanLease,
	type PlanLeaseRequest,
	PRIORITY_AGE_MS,
	type WorkPriorityClass,
} from "./types.ts";
import { scopedRunKey } from "./usage.ts";

const MANUAL_PROBE_COOLDOWN_MS = 60_000;
const LIMITED_PROBE_INTERVAL_MS = 10 * 60_000;

const CAP_SCOPE_ORDER = ["thread", "staff", "project", "chief", "account"] as const;
type BudgetCapScopeKind = (typeof CAP_SCOPE_ORDER)[number];
type BudgetCapWindow = "total" | "hour" | "day" | "month" | "run";
type BudgetCapUnit = "credits" | "tokens" | "wakes" | "runs_without_progress";
type LimitPhase = "ok" | "limited" | "unavailable";

const SCOPE_ORDER_INDEX: Readonly<Record<BudgetCapScopeKind, number>> = Object.freeze({
	thread: 0,
	staff: 1,
	project: 2,
	chief: 3,
	account: 4,
});

const UTILITY_PACING_EXEMPT_PURPOSES = new Set(["guard", "admission", "probe"]);

function effectivePriorityRank(priority: WorkPriorityClass, waitedMs: number): 0 | 1 | 2 {
	const base: 0 | 1 | 2 = priority === "interactive" ? 0 : priority === "principal" ? 1 : 2;
	if (waitedMs >= PRIORITY_AGE_MS) {
		return base === 0 ? 0 : ((base - 1) as 0 | 1);
	}
	return base;
}

function isBackgroundConsentValid(
	consentVersion: number | null | undefined,
	requiredVersion: number = BACKGROUND_CONSENT_TEXT_VERSION,
): boolean {
	return (
		typeof consentVersion === "number" &&
		Number.isSafeInteger(consentVersion) &&
		consentVersion >= requiredVersion
	);
}

function limitBackoffDelayMs(attemptIndex: number): number {
	const clamped = Math.max(
		0,
		Math.min(Math.floor(attemptIndex), LIMIT_BACKOFF_STEPS_MS.length - 1),
	);
	return LIMIT_BACKOFF_STEPS_MS[clamped] ?? 900_000;
}

export interface BudgetCap {
	readonly id: string;
	readonly scope: { readonly kind: BudgetCapScopeKind; readonly ref?: string };
	readonly window: BudgetCapWindow;
	readonly unit: BudgetCapUnit;
	readonly limit: number;
	readonly action: "notify" | "pause";
}

export interface BudgetUsageValues {
	readonly credits: number;
	readonly tokens: number;
	readonly wakes?: number;
	readonly runsWithoutProgress?: number;
	readonly pendingPeerCredits?: number;
	readonly pendingPeerTokens?: number;
}

interface BudgetEstimate {
	readonly credits: number;
	readonly tokens: number;
	readonly wakes?: number;
}

interface BudgetEvaluationInput {
	readonly request: PlanLeaseRequest;
	readonly caps: readonly BudgetCap[];
	readonly nowMs: number;
	readonly estimate?: BudgetEstimate;
	readonly usageForCap: (cap: BudgetCap, windowKey: string) => Effect.Effect<BudgetUsageValues>;
}

interface BudgetEvaluationResult {
	readonly denied?: {
		readonly cap: BudgetCap;
		readonly windowKey: string;
		readonly remaining: number;
	};
	readonly notices: readonly {
		readonly cap: BudgetCap;
		readonly windowKey: string;
		readonly remaining: number;
	}[];
	readonly remainingBudget?: number;
}

function utcWindowKey(
	window: BudgetCapWindow,
	nowMs: number,
	threadId?: ThreadId,
	runId?: string,
): string {
	switch (window) {
		case "total":
			return "total";
		case "run":
			if (threadId !== undefined && runId !== undefined) {
				return scopedRunKey({ threadId, runId });
			}
			return runId ?? "run";
		case "hour":
			return new Date(nowMs).toISOString().slice(0, 13);
		case "day":
			return new Date(nowMs).toISOString().slice(0, 10);
		case "month":
			return new Date(nowMs).toISOString().slice(0, 7);
	}
}

function capMatchesRequest(cap: BudgetCap, request: PlanLeaseRequest): boolean {
	switch (cap.scope.kind) {
		case "thread":
			return (
				request.threadId !== undefined &&
				(cap.scope.ref === undefined || cap.scope.ref === request.threadId)
			);
		case "staff":
			return (
				request.staffId !== undefined &&
				(cap.scope.ref === undefined || cap.scope.ref === request.staffId)
			);
		case "project":
			return (
				request.projectId !== undefined &&
				(cap.scope.ref === undefined || cap.scope.ref === request.projectId)
			);
		case "chief":
			return (
				request.chiefId !== undefined &&
				(cap.scope.ref === undefined || cap.scope.ref === request.chiefId)
			);
		case "account":
			return cap.scope.ref === undefined || cap.scope.ref === request.accountId;
	}
}

export function evaluateHierarchicalCaps(
	input: BudgetEvaluationInput,
): Effect.Effect<BudgetEvaluationResult> {
	return Effect.gen(function* () {
		const ordered = input.caps
			.filter((cap) => capMatchesRequest(cap, input.request))
			.sort((a, b) => SCOPE_ORDER_INDEX[a.scope.kind] - SCOPE_ORDER_INDEX[b.scope.kind]);
		const estimate = input.estimate ?? { credits: 0, tokens: 0, wakes: 0 };
		let denied:
			| { readonly cap: BudgetCap; readonly windowKey: string; readonly remaining: number }
			| undefined;
		const notices: {
			readonly cap: BudgetCap;
			readonly windowKey: string;
			readonly remaining: number;
		}[] = [];
		let minRemaining: number | undefined;

		for (const cap of ordered) {
			const key = utcWindowKey(
				cap.window,
				input.nowMs,
				input.request.threadId,
				input.request.runId,
			);
			const usage = yield* input.usageForCap(cap, key);
			if (cap.unit === "runs_without_progress") {
				const current = usage.runsWithoutProgress ?? 0;
				const remaining = Math.max(0, cap.limit - current);
				if (current >= cap.limit) {
					if (cap.action === "pause") {
						denied ??= { cap, windowKey: key, remaining };
					} else {
						notices.push({ cap, windowKey: key, remaining });
					}
				}
				continue;
			}
			const acked =
				cap.unit === "credits"
					? usage.credits
					: cap.unit === "tokens"
						? usage.tokens
						: (usage.wakes ?? 0);
			const pendingPeer =
				cap.unit === "credits"
					? (usage.pendingPeerCredits ?? 0)
					: cap.unit === "tokens"
						? (usage.pendingPeerTokens ?? 0)
						: 0;
			const est =
				cap.unit === "credits"
					? estimate.credits
					: cap.unit === "tokens"
						? estimate.tokens
						: (estimate.wakes ?? 0);
			const current = acked + pendingPeer;
			const remaining = Math.max(0, cap.limit - current);
			if (minRemaining === undefined || remaining < minRemaining) {
				minRemaining = remaining;
			}
			const breached = est > 0 ? current + est > cap.limit : current >= cap.limit;
			if (breached) {
				if (cap.action === "pause") {
					denied ??= { cap, windowKey: key, remaining };
				} else {
					notices.push({ cap, windowKey: key, remaining });
				}
			}
		}

		return {
			...(denied !== undefined ? { denied } : {}),
			notices,
			...(minRemaining !== undefined ? { remainingBudget: minRemaining } : {}),
		};
	});
}

interface PacingWindow {
	readonly usedPercent: number;
	readonly windowMinutes?: number;
	readonly resetsAtMs?: number;
	readonly velocity?: number;
}

interface PacingCheckOptions {
	readonly purpose?: string;
	readonly isRenewal?: boolean;
	readonly nowMs: number;
}

function normalizeUtilizationPercent(utilization: number): number {
	if (!Number.isFinite(utilization) || utilization < 0) return 0;
	if (utilization <= 1) return utilization * 100;
	return utilization;
}

export function isPaced(
	windows: readonly PacingWindow[],
	priority: WorkPriorityClass,
	options: PacingCheckOptions,
): boolean {
	for (const win of windows) {
		if (win.resetsAtMs !== undefined && win.resetsAtMs <= options.nowMs) continue;
		const usedPercent = normalizeUtilizationPercent(win.usedPercent);
		if (usedPercent >= 95 && priority !== "interactive") {
			return true;
		}
		if (
			usedPercent >= 85 &&
			(priority === "background" || priority === "compaction") &&
			!options.isRenewal
		) {
			return true;
		}
		if (
			usedPercent >= 70 &&
			priority === "utility" &&
			!(options.purpose !== undefined && UTILITY_PACING_EXEMPT_PURPOSES.has(options.purpose))
		) {
			let velocity = win.velocity;
			if (
				velocity === undefined &&
				win.windowMinutes !== undefined &&
				win.windowMinutes > 0 &&
				win.resetsAtMs !== undefined
			) {
				const elapsed = 1 - (win.resetsAtMs - options.nowMs) / (win.windowMinutes * 60_000);
				if (elapsed > 0) {
					velocity = usedPercent / 100 / elapsed;
				}
			}
			if (velocity !== undefined && velocity > 1.2) {
				return true;
			}
		}
	}
	return false;
}

interface PeerDemandEntry {
	readonly hostId: string;
	readonly holding: number;
	readonly demand: {
		readonly interactive: number;
		readonly principal: number;
		readonly background: number;
		readonly waitingSince?: number;
	};
}

interface SharedCapacityInput {
	readonly hostId: string;
	readonly entries: readonly PeerDemandEntry[];
	readonly connected: ReadonlySet<string>;
	readonly reachable: boolean;
	readonly cap: number | null;
	readonly nowMs: number;
}

interface SharedCapacityAllocation {
	readonly slots: number | null;
	readonly starts: number | null;
	readonly yieldAtBoundary: boolean;
}

function comparePeerOrder(a: PeerDemandEntry, b: PeerDemandEntry): number {
	return (
		Number(b.demand.interactive > 0) - Number(a.demand.interactive > 0) ||
		Number(b.demand.principal > 0) - Number(a.demand.principal > 0) ||
		(a.demand.waitingSince ?? Number.POSITIVE_INFINITY) -
			(b.demand.waitingSince ?? Number.POSITIVE_INFINITY) ||
		(a.hostId < b.hostId ? -1 : a.hostId > b.hostId ? 1 : 0)
	);
}

function distributeSlots(budget: number, needs: readonly number[]): number[] {
	let low = 0;
	let high = Math.min(
		budget,
		needs.reduce((max, n) => Math.max(max, n), 0),
	);
	while (low < high) {
		const level = low + Math.ceil((high - low) / 2);
		const used = needs.reduce((total, n) => total + Math.min(n, level), 0);
		if (used > budget) high = level - 1;
		else low = level;
	}
	const result = needs.map((n) => Math.min(n, low));
	let left = budget - result.reduce((a, b) => a + b, 0);
	return result.map((n, i) => {
		if (left === 0 || n === needs[i]) return n;
		left -= 1;
		return n + 1;
	});
}

export function sharedCapacity(input: SharedCapacityInput): SharedCapacityAllocation {
	const { hostId, entries, connected, reachable, cap, nowMs } = input;
	if (cap === null) return { slots: null, starts: null, yieldAtBoundary: false };
	if (!Number.isSafeInteger(cap) || cap < 1) {
		throw new RangeError("invalid_plan_capacity");
	}
	const mine = entries.find((e) => e.hostId === hostId);
	if (!reachable) {
		return {
			slots: cap,
			starts: Math.max(0, cap - (mine?.holding ?? 0)),
			yieldAtBoundary: false,
		};
	}
	const hosts = entries
		.filter(
			(e) =>
				connected.has(e.hostId) &&
				(e.holding > 0 ||
					e.demand.interactive > 0 ||
					e.demand.principal > 0 ||
					e.demand.background > 0),
		)
		.sort(comparePeerOrder);
	const needs = hosts.map((e) =>
		Math.max(e.holding, e.demand.interactive + e.demand.principal + e.demand.background),
	);
	const slots = distributeSlots(cap, needs);
	const waiters = hosts
		.map((host, index) => ({ host, index }))
		.filter(
			({ host, index }) =>
				host.holding === 0 &&
				(slots[index] ?? 0) === 0 &&
				host.demand.waitingSince !== undefined &&
				nowMs - host.demand.waitingSince > PRIORITY_AGE_MS,
		)
		.sort(
			(a, b) =>
				(a.host.demand.waitingSince ?? 0) - (b.host.demand.waitingSince ?? 0) ||
				comparePeerOrder(a.host, b.host),
		);
	const protectedWaiters = new Set<number>();
	for (const waiter of waiters) {
		let donor = -1;
		for (let i = hosts.length - 1; i >= 0; i--) {
			if (!protectedWaiters.has(i) && (slots[i] ?? 0) > 0) {
				donor = i;
				break;
			}
		}
		if (donor < 0) break;
		slots[donor] = (slots[donor] ?? 0) - 1;
		slots[waiter.index] = 1;
		protectedWaiters.add(waiter.index);
	}
	const free = Math.max(0, cap - hosts.reduce((sum, e) => sum + e.holding, 0));
	const starts = distributeSlots(
		free,
		hosts.map((e, i) => Math.max(0, (slots[i] ?? 0) - e.holding)),
	);
	const idx = hosts.findIndex((e) => e.hostId === hostId);
	const mySlots = idx >= 0 ? (slots[idx] ?? 0) : 0;
	const myStarts = idx >= 0 ? (starts[idx] ?? 0) : 0;
	return {
		slots: mySlots,
		starts: myStarts,
		yieldAtBoundary: (mine?.holding ?? 0) > mySlots,
	};
}

interface PeerLimitState {
	readonly state: LimitPhase;
	readonly sinceMs?: number;
	readonly code?: string;
	readonly lastProbeAtMs?: number;
	readonly resetAtMs?: number;
}

function adoptPeerLimit(local: PeerLimitState, peer: PeerLimitState): PeerLimitState | undefined {
	if (peer.state !== "ok" && peer.state !== "limited") return undefined;
	if (peer.sinceMs === undefined || peer.sinceMs < (local.sinceMs ?? -1)) return undefined;
	if (peer.sinceMs === local.sinceMs && (peer.state !== "limited" || local.state === "limited")) {
		return undefined;
	}
	return peer;
}

const GOVERNOR_SCHEMA_V1_STATEMENTS: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS inference_governor_limits (
	profile_id TEXT PRIMARY KEY,
	phase TEXT NOT NULL CHECK (phase IN ('ok', 'limited', 'unavailable')),
	code TEXT,
	since_ms INTEGER,
	reset_at_ms INTEGER,
	next_probe_at_ms INTEGER,
	last_probe_at_ms INTEGER,
	last_probe_ok INTEGER CHECK (last_probe_ok IS NULL OR last_probe_ok IN (0, 1)),
	last_manual_probe_at_ms INTEGER,
	probe_attempts INTEGER NOT NULL DEFAULT 0 CHECK (probe_attempts >= 0),
	pending_phase TEXT CHECK (pending_phase IS NULL OR pending_phase IN ('ok', 'limited', 'unavailable')),
	pending_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (pending_confirmations >= 0),
	generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
	utilization_pct REAL,
	velocity REAL,
	updated_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
]);

function ensureGovernorSchema(tx: SqlTransaction): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		for (const statement of GOVERNOR_SCHEMA_V1_STATEMENTS) {
			yield* tx.run(statement);
		}
	});
}

interface PersistedProfileLimit {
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
}

interface RawLimitRow {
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
}

function defaultProfileLimit(profileId: InferenceProfileId, nowMs: number): PersistedProfileLimit {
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
	};
}

function mapRawLimitRow(row: RawLimitRow): PersistedProfileLimit {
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
	};
}

function persistProfileLimit(
	tx: SqlTransaction,
	state: PersistedProfileLimit,
): Effect.Effect<void, SqlError> {
	return tx.run(
		`INSERT INTO inference_governor_limits(
			profile_id, phase, code, since_ms, reset_at_ms, next_probe_at_ms, last_probe_at_ms,
			last_probe_ok, last_manual_probe_at_ms, probe_attempts, pending_phase,
			pending_confirmations, generation, utilization_pct, velocity, updated_at_ms
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
			updated_at_ms = excluded.updated_at_ms`,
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
	);
}

interface WaiterSortKey {
	readonly priority: WorkPriorityClass;
	readonly enqueuedAtMs: number;
	readonly projectKey: string;
	readonly arrivalSeq: number;
}

function compareWaiters(
	a: WaiterSortKey,
	b: WaiterSortKey,
	nowMs: number,
	projectLastServed: ReadonlyMap<string, number>,
): number {
	const rankA = effectivePriorityRank(a.priority, nowMs - a.enqueuedAtMs);
	const rankB = effectivePriorityRank(b.priority, nowMs - b.enqueuedAtMs);
	if (rankA !== rankB) return rankA - rankB;
	if (rankA === 2) {
		const servedA = projectLastServed.get(a.projectKey) ?? 0;
		const servedB = projectLastServed.get(b.projectKey) ?? 0;
		if (servedA !== servedB) return servedA - servedB;
	}
	return a.arrivalSeq - b.arrivalSeq;
}

interface ProbeAnswerInput {
	readonly profileId: InferenceProfileId;
	readonly kind: "ok" | "limited" | "unavailable";
	readonly aborted?: boolean;
	readonly manual?: boolean;
	readonly expectedGeneration?: number;
	readonly resetAtMs?: number;
	readonly retryAfterMs?: number;
	readonly code?: string;
}

interface ProbeAnswerResult {
	readonly applied: boolean;
	readonly phase: LimitPhase;
	readonly generation: number;
	readonly retryAtMs?: number;
	readonly cooldownUntilMs?: number;
}

interface PlanGovernorOptions {
	readonly db?: SqlExecutor;
	readonly defaultCapacity?: number;
	readonly profileCapacity?: (profileId: InferenceProfileId) => number;
	readonly requiredConsentVersion?: number;
	readonly policyCaps?: (request: PlanLeaseRequest) => Effect.Effect<readonly BudgetCap[]>;
	readonly usageForCap?: (
		cap: BudgetCap,
		windowKey: string,
		request: PlanLeaseRequest,
	) => Effect.Effect<BudgetUsageValues>;
	readonly estimateForRequest?: (request: PlanLeaseRequest) => Effect.Effect<BudgetEstimate>;
	readonly purposeForRequest?: (request: PlanLeaseRequest) => string | undefined;
	readonly onBudgetNotice?: (
		cap: BudgetCap,
		windowKey: string,
		request: PlanLeaseRequest,
	) => Effect.Effect<void>;
	readonly pacingEnabled?: (profileId: InferenceProfileId) => boolean;
}

export interface PlanGovernorHandle extends PlanGovernorService {
	readonly recordProbeAnswer: (input: ProbeAnswerInput) => Effect.Effect<ProbeAnswerResult>;
	readonly observePacingWindows: (
		profileId: InferenceProfileId,
		windows: readonly PacingWindow[],
	) => Effect.Effect<void>;
	readonly setProfileCapacity: (
		profileId: InferenceProfileId,
		capacity: number | null,
	) => Effect.Effect<void>;
	readonly profileLimitSnapshot: (
		profileId: InferenceProfileId,
	) => Effect.Effect<PersistedProfileLimit>;
	readonly syncPeerLimit: (
		profileId: InferenceProfileId,
		peer: PeerLimitState,
	) => Effect.Effect<boolean>;
	readonly demandForProfile: (profileId: InferenceProfileId) => Effect.Effect<{
		readonly holding: number;
		readonly demand: {
			readonly interactive: number;
			readonly principal: number;
			readonly background: number;
			readonly waitingSince?: number;
		};
	}>;
}

interface InternalLease {
	readonly leaseId: string;
	readonly profileId: InferenceProfileId;
	readonly priority: WorkPriorityClass;
	readonly acquiredAtMs: number;
	readonly nested: boolean;
	readonly parentLeaseId?: string;
	readonly preemptedRef: Ref.Ref<boolean>;
	activeRequest: boolean;
	nestedChildren: number;
	released: boolean;
	probing: boolean;
	idleFiber: Fiber.Fiber<void, never> | undefined;
}

const probeDue = ({ nextProbeAtMs }: PersistedProfileLimit, nowMs: number): boolean =>
	nextProbeAtMs !== null && nextProbeAtMs <= nowMs;

const limitRefusal = ({ nextProbeAtMs, phase, profileId }: PersistedProfileLimit): GovernorError =>
	new GovernorError({
		code: phase === "limited" ? "profile_limited" : "profile_unavailable",
		message: `Profile ${profileId} is ${phase === "limited" ? "rate or plan limited" : "temporarily unavailable"}`,
		...(nextProbeAtMs !== null ? { retryAtMs: nextProbeAtMs } : {}),
	});

interface InternalWaiter extends WaiterSortKey {
	readonly request: PlanLeaseRequest;
	readonly deferred: Deferred.Deferred<PlanLease, GovernorError>;
	cancelled: boolean;
}

export function makePlanGovernor(
	options: PlanGovernorOptions = {},
): Effect.Effect<PlanGovernorHandle, SqlError, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const governorScope = yield* Effect.scope;
		const limitsMap = new Map<InferenceProfileId, PersistedProfileLimit>();

		if (options.db) {
			const db = options.db;
			yield* db.transaction((tx) => ensureGovernorSchema(tx));
			const rows = yield* db.transaction((tx) =>
				tx.all<RawLimitRow>("SELECT * FROM inference_governor_limits"),
			);
			for (const row of rows) {
				const mapped = mapRawLimitRow(row);
				limitsMap.set(mapped.profileId, mapped);
			}
		}

		const pacingWindows = new Map<InferenceProfileId, readonly PacingWindow[]>();
		for (const state of limitsMap.values()) {
			if (state.utilizationPct !== null) {
				pacingWindows.set(state.profileId, [
					{
						usedPercent: state.utilizationPct,
						...(state.velocity !== null ? { velocity: state.velocity } : {}),
						...(state.resetAtMs !== null ? { resetsAtMs: state.resetAtMs } : {}),
					},
				]);
			}
		}

		const capacityOverrides = new Map<InferenceProfileId, number | null>();
		const activeLeases = new Map<string, InternalLease>();
		const queuesByProfile = new Map<InferenceProfileId, InternalWaiter[]>();
		const projectLastServed = new Map<InferenceProfileId, Map<string, number>>();
		const wakeupQueue = yield* Queue.dropping<void>(1);
		const closedRef = yield* Ref.make(false);

		let arrivalCounter = 0;
		let leaseCounter = 0;
		let roundRobinCounter = 0;

		const requiredConsent = options.requiredConsentVersion ?? BACKGROUND_CONSENT_TEXT_VERSION;

		const capacityFor = (profileId: InferenceProfileId): number => {
			const override = capacityOverrides.get(profileId);
			if (override !== undefined) return override ?? Number.POSITIVE_INFINITY;
			if (options.profileCapacity) return options.profileCapacity(profileId);
			return options.defaultCapacity ?? Number.POSITIVE_INFINITY;
		};

		const signalWakeup = (): Effect.Effect<void> =>
			Queue.offer(wakeupQueue, undefined).pipe(Effect.asVoid);

		const getLimitState = (profileId: InferenceProfileId, nowMs: number): PersistedProfileLimit =>
			limitsMap.get(profileId) ?? defaultProfileLimit(profileId, nowMs);

		const saveLimitState = (state: PersistedProfileLimit): Effect.Effect<void> => {
			limitsMap.set(state.profileId, state);
			if (!options.db) return Effect.void;
			const db = options.db;
			return db.transaction((tx) => persistProfileLimit(tx, state)).pipe(Effect.orDie);
		};

		const countActiveSlots = (profileId: InferenceProfileId): number => {
			let count = 0;
			for (const lease of activeLeases.values()) {
				if (
					!lease.released &&
					lease.profileId === profileId &&
					!lease.nested &&
					lease.priority !== "utility"
				) {
					count += 1;
				}
			}
			return count;
		};

		const cancelIdleTimer = (lease: InternalLease): Effect.Effect<void> => {
			const fiber = lease.idleFiber;
			lease.idleFiber = undefined;
			if (!fiber || fiber === Fiber.getCurrent()) {
				return Effect.void;
			}
			return Fiber.interrupt(fiber);
		};

		const releaseInternalLease = (
			lease: InternalLease,
			skipCancelIdle = false,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (lease.released) return;
				lease.released = true;
				if (!skipCancelIdle) {
					yield* cancelIdleTimer(lease);
				}
				activeLeases.delete(lease.leaseId);
				if (lease.parentLeaseId !== undefined) {
					const parent = activeLeases.get(lease.parentLeaseId);
					if (parent && parent.nestedChildren > 0) {
						parent.nestedChildren -= 1;
						if (!parent.activeRequest && parent.nestedChildren === 0 && !parent.released) {
							yield* armIdleTimer(parent);
						}
					}
				}
				yield* signalWakeup();
			});

		const armIdleTimer = (lease: InternalLease): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* cancelIdleTimer(lease);
				if (lease.released || lease.activeRequest || lease.nestedChildren > 0 || lease.nested) {
					return;
				}
				let selfFiber: Fiber.Fiber<void, never> | undefined;
				const fiber = yield* clock.sleep(Duration.millis(PLAN_IDLE_EXPIRY_MS)).pipe(
					Effect.flatMap(() =>
						Effect.suspend(() => {
							if (selfFiber !== undefined && lease.idleFiber !== selfFiber) {
								return Effect.void;
							}
							lease.idleFiber = undefined;
							if (lease.released || lease.activeRequest || lease.nestedChildren > 0) {
								return Effect.void;
							}
							return releaseInternalLease(lease, true);
						}),
					),
					Effect.forkIn(governorScope),
				);
				selfFiber = fiber;
				lease.idleFiber = fiber;
			});

		const buildPublicLease = (internal: InternalLease): PlanLease => ({
			leaseId: internal.leaseId,
			profileId: internal.profileId,
			priority: internal.priority,
			acquiredAtMs: internal.acquiredAtMs,
			preempted: () => Ref.get(internal.preemptedRef),
			markActiveRequest: (active: boolean) =>
				Effect.gen(function* () {
					if (internal.released) return;
					const answered = internal.probing && internal.activeRequest && !active;
					internal.activeRequest = active;
					if (answered) {
						internal.probing = false;
						yield* recordLimitSignal({ profileId: internal.profileId, kind: "recovered" });
					}
					if (active) {
						yield* cancelIdleTimer(internal);
					} else {
						yield* armIdleTimer(internal);
					}
				}),
			release: releaseInternalLease(internal),
		});

		const signalPreemption = (
			profileId: InferenceProfileId,
			incomingRank: 0 | 1 | 2,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				for (const lease of activeLeases.values()) {
					if (lease.released || lease.nested || lease.profileId !== profileId) continue;
					const holderRank = effectivePriorityRank(lease.priority, 0);
					if (holderRank > incomingRank) {
						yield* Ref.set(lease.preemptedRef, true);
					}
				}
			});

		const checkBudgetAndConsent = (
			request: PlanLeaseRequest,
			nowMs: number,
		): Effect.Effect<void, GovernorError> =>
			Effect.gen(function* () {
				// @guard:governor-background-consent
				if (
					request.priority === "background" &&
					!isBackgroundConsentValid(request.backgroundConsentVersion, requiredConsent)
				) {
					return yield* Effect.fail(
						new GovernorError({
							code: "consent_required",
							message: "Background work requires owner consent at current text version",
						}),
					);
				}

				if (options.policyCaps && options.usageForCap) {
					const caps = yield* options.policyCaps(request);
					const estimate = options.estimateForRequest
						? yield* options.estimateForRequest(request)
						: { credits: 0, tokens: 0, wakes: 0 };
					const usageForCap = options.usageForCap;
					const evaluation = yield* evaluateHierarchicalCaps({
						request,
						caps,
						nowMs,
						estimate,
						usageForCap: (cap, key) => usageForCap(cap, key, request),
					});
					if (evaluation.denied) {
						return yield* Effect.fail(
							new GovernorError({
								code: "budget_exceeded",
								scope: evaluation.denied.cap.scope.kind,
								message: `Budget exceeded for ${evaluation.denied.cap.scope.kind} cap ${evaluation.denied.cap.id}`,
							}),
						);
					}
					if (options.onBudgetNotice) {
						for (const notice of evaluation.notices) {
							yield* options.onBudgetNotice(notice.cap, notice.windowKey, request);
						}
					}
				}
			});

		const grantLease = (
			request: PlanLeaseRequest,
			nowMs: number,
			parent?: InternalLease,
			probing = false,
		): Effect.Effect<PlanLease> =>
			Effect.gen(function* () {
				leaseCounter += 1;
				const leaseId = `pl_${leaseCounter}`;
				const preemptedRef = yield* Ref.make(false);
				const internal: InternalLease = {
					leaseId,
					profileId: request.profileId,
					priority: request.priority,
					acquiredAtMs: nowMs,
					nested: parent !== undefined,
					...(parent !== undefined ? { parentLeaseId: parent.leaseId } : {}),
					preemptedRef,
					activeRequest: false,
					nestedChildren: 0,
					released: false,
					probing,
					idleFiber: undefined,
				};
				if (parent !== undefined) {
					parent.nestedChildren += 1;
					yield* cancelIdleTimer(parent);
				}
				activeLeases.set(leaseId, internal);
				yield* armIdleTimer(internal);
				return buildPublicLease(internal);
			});

		const removeWaiterFromQueue = (profileId: InferenceProfileId, waiter: InternalWaiter): void => {
			const queue = queuesByProfile.get(profileId);
			if (!queue) return;
			const idx = queue.indexOf(waiter);
			if (idx !== -1) {
				queue.splice(idx, 1);
			}
			if (queue.length === 0) {
				queuesByProfile.delete(profileId);
			}
		};

		const drainQueues = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const nowMs = yield* clock.currentTimeMillis;
				const profileIds = [...queuesByProfile.keys()];
				for (const profileId of profileIds) {
					const queue = queuesByProfile.get(profileId);
					if (!queue) continue;
					const activeWaiters = queue.filter((w) => !w.cancelled);
					if (activeWaiters.length === 0) {
						if (queue.every((w) => w.cancelled)) {
							queuesByProfile.delete(profileId);
							projectLastServed.delete(profileId);
						}
						continue;
					}
					const servedMap = projectLastServed.get(profileId) ?? new Map<string, number>();
					const limitState = getLimitState(profileId, nowMs);
					const cap = capacityFor(profileId);
					const windows = pacingWindows.get(profileId) ?? [];
					const pacingOn = options.pacingEnabled ? options.pacingEnabled(profileId) : true;

					const sorted = [...activeWaiters].sort((a, b) => compareWaiters(a, b, nowMs, servedMap));

					for (let i = 0; i < sorted.length; i++) {
						const waiter = sorted[i];
						if (!waiter || waiter.cancelled) continue;

						if (limitState.phase !== "ok") {
							removeWaiterFromQueue(profileId, waiter);
							yield* Deferred.fail(waiter.deferred, limitRefusal(limitState));
							continue;
						}

						const checkResult = yield* Effect.exit(checkBudgetAndConsent(waiter.request, nowMs));
						if (checkResult._tag === "Failure") {
							removeWaiterFromQueue(profileId, waiter);
							yield* Deferred.failCause(waiter.deferred, checkResult.cause);
							continue;
						}

						if (waiter.cancelled) {
							removeWaiterFromQueue(profileId, waiter);
							continue;
						}

						const purpose = options.purposeForRequest?.(waiter.request);
						if (
							pacingOn &&
							windows.length > 0 &&
							isPaced(windows, waiter.request.priority, {
								...(purpose !== undefined ? { purpose } : {}),
								isRenewal: false,
								nowMs,
							})
						) {
							continue;
						}

						const needsSlot = waiter.request.priority !== "utility";
						const usedSlots = countActiveSlots(profileId);
						if (needsSlot && usedSlots >= cap) {
							const waiterRank = effectivePriorityRank(
								waiter.request.priority,
								nowMs - waiter.enqueuedAtMs,
							);
							if (waiterRank < 2) {
								yield* signalPreemption(profileId, waiterRank);
							}
							continue;
						}

						const effectiveRank = effectivePriorityRank(
							waiter.request.priority,
							nowMs - waiter.enqueuedAtMs,
						);
						if (
							effectiveRank === 2 ||
							waiter.request.priority === "background" ||
							waiter.request.priority === "compaction" ||
							waiter.request.priority === "utility"
						) {
							roundRobinCounter += 1;
							servedMap.set(waiter.projectKey, roundRobinCounter);
							projectLastServed.set(profileId, servedMap);
						}
						removeWaiterFromQueue(profileId, waiter);
						const lease = yield* grantLease(waiter.request, nowMs);
						const delivered = yield* Deferred.succeed(waiter.deferred, lease);
						if (!delivered) {
							yield* lease.release;
						}
					}

					const currentQueue = queuesByProfile.get(profileId);
					if (currentQueue) {
						for (let j = currentQueue.length - 1; j >= 0; j--) {
							if (currentQueue[j]?.cancelled) {
								currentQueue.splice(j, 1);
							}
						}
						if (currentQueue.length === 0) {
							queuesByProfile.delete(profileId);
						}
					}
				}
			});

		const nextAgingDelayMs = (nowMs: number): number | undefined => {
			let earliest: number | undefined;
			for (const queue of queuesByProfile.values()) {
				for (const waiter of queue) {
					if (waiter.cancelled) continue;
					if (waiter.request.priority === "interactive") continue;
					const ageAt = waiter.enqueuedAtMs + PRIORITY_AGE_MS;
					if (ageAt > nowMs) {
						const delta = ageAt - nowMs;
						if (earliest === undefined || delta < earliest) {
							earliest = delta;
						}
					}
				}
			}
			return earliest;
		};

		const schedulerLoop = Effect.forever(
			Effect.gen(function* () {
				const nowMs = yield* clock.currentTimeMillis;
				const agingDelay = nextAgingDelayMs(nowMs);
				if (agingDelay !== undefined) {
					yield* Effect.raceFirst(
						Queue.take(wakeupQueue),
						clock.sleep(Duration.millis(agingDelay)),
					);
				} else {
					yield* Queue.take(wakeupQueue);
				}
				const isClosed = yield* Ref.get(closedRef);
				if (isClosed) return;
				yield* drainQueues();
			}),
		);

		const schedulerFiber = yield* Effect.forkScoped(schedulerLoop);

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				yield* Ref.set(closedRef, true);
				yield* Queue.shutdown(wakeupQueue);
				yield* Fiber.interrupt(schedulerFiber);
				for (const queue of queuesByProfile.values()) {
					for (const waiter of queue) {
						if (!waiter.cancelled) {
							waiter.cancelled = true;
							yield* Deferred.fail(
								waiter.deferred,
								new GovernorError({
									code: "closed",
									message: "PlanGovernor shut down",
								}),
							);
						}
					}
				}
				queuesByProfile.clear();
				for (const lease of [...activeLeases.values()]) {
					yield* cancelIdleTimer(lease);
					lease.released = true;
				}
				activeLeases.clear();
			}),
		);

		const acquireInner = (request: PlanLeaseRequest): Effect.Effect<PlanLease, GovernorError> =>
			Effect.gen(function* () {
				const closed = yield* Ref.get(closedRef);
				if (closed) {
					return yield* Effect.fail(
						new GovernorError({
							code: "closed",
							message: "PlanGovernor is closed",
						}),
					);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const limitState = getLimitState(request.profileId, nowMs);
				// invariant(mission-control-10): an old limit is neither spare quota nor a lasting refusal. Once its check is due, one request asks the account again and the rest keep waiting for that answer.
				const probing = limitState.phase !== "ok";
				if (probing && (!probeDue(limitState, nowMs) || request.nestedParentLeaseId !== undefined))
					return yield* limitRefusal(limitState);

				yield* checkBudgetAndConsent(request, nowMs);

				if (request.nestedParentLeaseId !== undefined) {
					if (request.priority !== "utility" && request.priority !== "compaction") {
						return yield* Effect.fail(
							new GovernorError({
								code: "invalid_request",
								message: "Nested leases are only permitted for utility and compaction priorities",
							}),
						);
					}
					const parent = activeLeases.get(request.nestedParentLeaseId);
					if (!parent || parent.released || parent.profileId !== request.profileId) {
						return yield* Effect.fail(
							new GovernorError({
								code: "invalid_request",
								message: `Enclosing parent lease ${request.nestedParentLeaseId} is not active for profile ${request.profileId}`,
							}),
						);
					}
					return yield* grantLease(request, nowMs, parent);
				}

				const windows = pacingWindows.get(request.profileId) ?? [];
				const pacingOn = options.pacingEnabled ? options.pacingEnabled(request.profileId) : true;
				const purpose = options.purposeForRequest?.(request);
				const pacedNow =
					pacingOn &&
					windows.length > 0 &&
					isPaced(windows, request.priority, {
						...(purpose !== undefined ? { purpose } : {}),
						isRenewal: false,
						nowMs,
					});

				const existingQueue = queuesByProfile.get(request.profileId);
				const hasQueued = existingQueue?.some((w) => !w.cancelled) ?? false;
				const cap = capacityFor(request.profileId);
				const needsSlot = request.priority !== "utility";

				if (!pacedNow && !hasQueued && (!needsSlot || countActiveSlots(request.profileId) < cap)) {
					if (
						request.priority === "background" ||
						request.priority === "compaction" ||
						request.priority === "utility"
					) {
						const servedMap = projectLastServed.get(request.profileId) ?? new Map<string, number>();
						roundRobinCounter += 1;
						servedMap.set(request.projectId ?? "", roundRobinCounter);
						projectLastServed.set(request.profileId, servedMap);
					}
					if (probing) {
						const current = getLimitState(request.profileId, nowMs);
						if (!probeDue(current, nowMs)) return yield* limitRefusal(current);
						const nextProbeAtMs = nowMs + LIMITED_PROBE_INTERVAL_MS;
						yield* saveLimitState({ ...current, nextProbeAtMs, updatedAtMs: nowMs });
					}
					return yield* grantLease(request, nowMs, undefined, probing);
				}
				if (probing) return yield* limitRefusal(limitState);

				const incomingRank = effectivePriorityRank(request.priority, 0);
				if (incomingRank < 2) {
					yield* signalPreemption(request.profileId, incomingRank);
				}

				arrivalCounter += 1;
				const deferred = yield* Deferred.make<PlanLease, GovernorError>();
				const waiter: InternalWaiter = {
					request,
					priority: request.priority,
					enqueuedAtMs: nowMs,
					projectKey: request.projectId ?? "",
					arrivalSeq: arrivalCounter,
					deferred,
					cancelled: false,
				};
				const list = queuesByProfile.get(request.profileId) ?? [];
				list.push(waiter);
				queuesByProfile.set(request.profileId, list);
				yield* signalWakeup();

				return yield* Deferred.await(deferred).pipe(
					Effect.onInterrupt(() =>
						Effect.gen(function* () {
							waiter.cancelled = true;
							const maybeDone = yield* Deferred.poll(deferred);
							if (Option.isSome(maybeDone)) {
								const exit = yield* Effect.exit(maybeDone.value);
								if (exit._tag === "Success") {
									yield* exit.value.release;
								}
							}
							const q = queuesByProfile.get(request.profileId);
							if (q) {
								const filtered = q.filter((item) => item !== waiter && !item.cancelled);
								if (filtered.length === 0) queuesByProfile.delete(request.profileId);
								else queuesByProfile.set(request.profileId, filtered);
							}
						}),
					),
				);
			});

		const acquireLease = (
			request: PlanLeaseRequest,
		): Effect.Effect<PlanLease, GovernorError, Scope.Scope> =>
			Effect.acquireRelease(acquireInner(request), (lease) => lease.release);

		const computeNextLimitedProbeMs = (
			nowMs: number,
			resetAtMs: number | null,
			retryAfterMs?: number,
		): number => {
			if (resetAtMs !== null) {
				const withGrace = resetAtMs + LIMIT_RESET_GRACE_MS;
				return withGrace > nowMs
					? Math.min(nowMs + LIMITED_PROBE_INTERVAL_MS, withGrace)
					: nowMs + LIMIT_RESET_GRACE_MS;
			}
			if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
				return nowMs + retryAfterMs;
			}
			return nowMs + LIMITED_PROBE_INTERVAL_MS;
		};

		const recordLimitSignal: PlanGovernorService["recordLimitSignal"] = (signal) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = getLimitState(signal.profileId, nowMs);
				if (signal.generation !== undefined && signal.generation < current.generation) {
					return;
				}
				if (signal.kind !== "recovered")
					for (const lease of activeLeases.values())
						if (lease.profileId === signal.profileId) lease.probing = false;

				const nextUtilization =
					signal.utilization !== undefined
						? normalizeUtilizationPercent(signal.utilization)
						: current.utilizationPct;
				const nextVelocity = signal.velocity !== undefined ? signal.velocity : current.velocity;
				if (signal.utilization !== undefined) {
					pacingWindows.set(signal.profileId, [
						{
							usedPercent: nextUtilization ?? 0,
							...(nextVelocity !== null ? { velocity: nextVelocity } : {}),
							...(signal.resetAtMs !== undefined ? { resetsAtMs: signal.resetAtMs } : {}),
						},
					]);
				}

				if (signal.kind === "rate_limited" || signal.kind === "plan_limited") {
					const resetAtMs = signal.resetAtMs ?? current.resetAtMs;
					const nextProbeAtMs = computeNextLimitedProbeMs(nowMs, resetAtMs, signal.retryAfterMs);
					const next: PersistedProfileLimit = {
						...current,
						phase: "limited",
						code: signal.kind,
						sinceMs:
							current.phase === "limited" && current.sinceMs !== null ? current.sinceMs : nowMs,
						resetAtMs,
						nextProbeAtMs,
						probeAttempts: current.phase === "limited" ? current.probeAttempts + 1 : 0,
						pendingPhase: null,
						pendingConfirmations: 0,
						generation: current.generation + 1,
						utilizationPct: nextUtilization,
						velocity: nextVelocity,
						updatedAtMs: nowMs,
					};
					yield* saveLimitState(next);
					yield* signalWakeup();
					return;
				}

				if (signal.kind === "unavailable") {
					if (current.phase === "limited") {
						yield* saveLimitState({
							...current,
							utilizationPct: nextUtilization,
							velocity: nextVelocity,
							updatedAtMs: nowMs,
						});
						return;
					}
					if (current.phase === "ok") {
						const nextConfirmations =
							current.pendingPhase === "unavailable" ? current.pendingConfirmations + 1 : 1;
						if (nextConfirmations < LIMIT_PROBE_CONFIRMATION_COUNT) {
							yield* saveLimitState({
								...current,
								pendingPhase: "unavailable",
								pendingConfirmations: nextConfirmations,
								utilizationPct: nextUtilization,
								velocity: nextVelocity,
								updatedAtMs: nowMs,
							});
							return;
						}
						const next: PersistedProfileLimit = {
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
							utilizationPct: nextUtilization,
							velocity: nextVelocity,
							updatedAtMs: nowMs,
						};
						yield* saveLimitState(next);
						yield* signalWakeup();
						return;
					}
					const nextAttempts = current.probeAttempts + 1;
					const next: PersistedProfileLimit = {
						...current,
						probeAttempts: nextAttempts,
						nextProbeAtMs: nowMs + limitBackoffDelayMs(nextAttempts),
						lastProbeAtMs: nowMs,
						lastProbeOk: false,
						utilizationPct: nextUtilization,
						velocity: nextVelocity,
						updatedAtMs: nowMs,
					};
					yield* saveLimitState(next);
					return;
				}

				const next: PersistedProfileLimit = {
					...current,
					phase: "ok",
					code: null,
					sinceMs: current.phase === "ok" ? current.sinceMs : nowMs,
					resetAtMs: null,
					nextProbeAtMs: null,
					lastProbeAtMs: nowMs,
					lastProbeOk: true,
					probeAttempts: 0,
					pendingPhase: null,
					pendingConfirmations: 0,
					generation: current.phase === "ok" ? current.generation : current.generation + 1,
					utilizationPct: nextUtilization,
					velocity: nextVelocity,
					updatedAtMs: nowMs,
				};
				yield* saveLimitState(next);
				yield* signalWakeup();
			});

		const recordProbeAnswer = (input: ProbeAnswerInput): Effect.Effect<ProbeAnswerResult> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = getLimitState(input.profileId, nowMs);

				if (input.aborted) {
					return {
						applied: false,
						phase: current.phase,
						generation: current.generation,
						...(current.nextProbeAtMs !== null ? { retryAtMs: current.nextProbeAtMs } : {}),
					};
				}

				if (input.manual) {
					if (
						current.lastManualProbeAtMs !== null &&
						current.lastManualProbeAtMs + MANUAL_PROBE_COOLDOWN_MS > nowMs
					) {
						const cooldownUntilMs = current.lastManualProbeAtMs + MANUAL_PROBE_COOLDOWN_MS;
						return {
							applied: false,
							phase: current.phase,
							generation: current.generation,
							cooldownUntilMs,
							...(current.nextProbeAtMs !== null ? { retryAtMs: current.nextProbeAtMs } : {}),
						};
					}
				}

				if (
					input.expectedGeneration !== undefined &&
					input.expectedGeneration !== current.generation
				) {
					return {
						applied: false,
						phase: current.phase,
						generation: current.generation,
						...(current.nextProbeAtMs !== null ? { retryAtMs: current.nextProbeAtMs } : {}),
					};
				}

				const manualStamp = input.manual ? nowMs : current.lastManualProbeAtMs;

				if (input.kind === current.phase) {
					if (input.kind === "ok") {
						const next: PersistedProfileLimit = {
							...current,
							lastManualProbeAtMs: manualStamp,
							lastProbeAtMs: nowMs,
							lastProbeOk: true,
							pendingPhase: null,
							pendingConfirmations: 0,
							updatedAtMs: nowMs,
						};
						yield* saveLimitState(next);
						return { applied: true, phase: next.phase, generation: next.generation };
					}
					const nextAttempts = current.probeAttempts + 1;
					const resetAtMs = input.resetAtMs ?? current.resetAtMs;
					const nextProbeAtMs =
						input.kind === "limited"
							? computeNextLimitedProbeMs(nowMs, resetAtMs, input.retryAfterMs)
							: nowMs + limitBackoffDelayMs(nextAttempts);
					const next: PersistedProfileLimit = {
						...current,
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
					yield* saveLimitState(next);
					return {
						applied: true,
						phase: next.phase,
						generation: next.generation,
						retryAtMs: nextProbeAtMs,
					};
				}

				const nextConfirmations =
					current.pendingPhase === input.kind ? current.pendingConfirmations + 1 : 1;
				if (nextConfirmations < LIMIT_PROBE_CONFIRMATION_COUNT) {
					const next: PersistedProfileLimit = {
						...current,
						lastManualProbeAtMs: manualStamp,
						lastProbeAtMs: nowMs,
						lastProbeOk: input.kind === "ok",
						pendingPhase: input.kind,
						pendingConfirmations: nextConfirmations,
						updatedAtMs: nowMs,
					};
					yield* saveLimitState(next);
					return {
						applied: false,
						phase: next.phase,
						generation: next.generation,
						...(next.nextProbeAtMs !== null ? { retryAtMs: next.nextProbeAtMs } : {}),
					};
				}

				const resetAtMs = input.kind === "limited" ? (input.resetAtMs ?? null) : null;
				const nextProbeAtMs =
					input.kind === "ok"
						? null
						: input.kind === "limited"
							? computeNextLimitedProbeMs(nowMs, resetAtMs, input.retryAfterMs)
							: nowMs + limitBackoffDelayMs(0);
				const next: PersistedProfileLimit = {
					...current,
					phase: input.kind,
					code: input.kind === "ok" ? null : (input.code ?? input.kind),
					sinceMs: nowMs,
					resetAtMs,
					nextProbeAtMs,
					lastProbeAtMs: nowMs,
					lastProbeOk: input.kind === "ok",
					lastManualProbeAtMs: manualStamp,
					probeAttempts: 0,
					pendingPhase: null,
					pendingConfirmations: 0,
					generation: current.generation + 1,
					updatedAtMs: nowMs,
				};
				yield* saveLimitState(next);
				yield* signalWakeup();
				return {
					applied: true,
					phase: next.phase,
					generation: next.generation,
					...(nextProbeAtMs !== null ? { retryAtMs: nextProbeAtMs } : {}),
				};
			});

		const profileState: PlanGovernorService["profileState"] = (profileId) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const state = getLimitState(profileId, nowMs);
				let activeCount = 0;
				for (const lease of activeLeases.values()) {
					if (!lease.released && lease.profileId === profileId) {
						activeCount += 1;
					}
				}
				const q = queuesByProfile.get(profileId);
				const queuedCount = q ? q.filter((w) => !w.cancelled).length : 0;
				return {
					phase: state.phase,
					...(state.nextProbeAtMs !== null ? { retryAtMs: state.nextProbeAtMs } : {}),
					activeCount,
					queuedCount,
				};
			});

		const observePacingWindows = (
			profileId: InferenceProfileId,
			windows: readonly PacingWindow[],
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				pacingWindows.set(profileId, windows);
				yield* signalWakeup();
			});

		const setProfileCapacity = (
			profileId: InferenceProfileId,
			capacity: number | null,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (capacity === null || (Number.isSafeInteger(capacity) && capacity >= 1)) {
					capacityOverrides.set(profileId, capacity);
					yield* signalWakeup();
				}
			});

		const profileLimitSnapshot = (
			profileId: InferenceProfileId,
		): Effect.Effect<PersistedProfileLimit> =>
			Effect.map(Clock.currentTimeMillis, (nowMs) => getLimitState(profileId, nowMs));

		const syncPeerLimit = (
			profileId: InferenceProfileId,
			peer: PeerLimitState,
		): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const current = getLimitState(profileId, nowMs);
				const adopted = adoptPeerLimit(
					{
						state: current.phase,
						...(current.sinceMs !== null ? { sinceMs: current.sinceMs } : {}),
						...(current.code !== null ? { code: current.code } : {}),
						...(current.lastProbeAtMs !== null ? { lastProbeAtMs: current.lastProbeAtMs } : {}),
						...(current.resetAtMs !== null ? { resetAtMs: current.resetAtMs } : {}),
					},
					peer,
				);
				if (!adopted) return false;
				const resetAtMs = adopted.state === "limited" ? (adopted.resetAtMs ?? null) : null;
				const nextProbeAtMs =
					adopted.state === "limited" ? computeNextLimitedProbeMs(nowMs, resetAtMs) : null;
				const next: PersistedProfileLimit = {
					...current,
					phase: adopted.state,
					code: adopted.state === "limited" ? (adopted.code ?? "plan_limited") : null,
					sinceMs: adopted.sinceMs ?? nowMs,
					resetAtMs,
					nextProbeAtMs,
					lastProbeAtMs: null,
					lastProbeOk: null,
					probeAttempts: 0,
					pendingPhase: null,
					pendingConfirmations: 0,
					generation: current.generation + 1,
					updatedAtMs: nowMs,
				};
				yield* saveLimitState(next);
				yield* signalWakeup();
				return true;
			});

		const demandForProfile = (profileId: InferenceProfileId) =>
			Effect.sync(() => {
				let holding = 0;
				let interactive = 0;
				let principal = 0;
				let background = 0;
				let waitingSince: number | undefined;
				for (const lease of activeLeases.values()) {
					if (
						lease.released ||
						lease.nested ||
						lease.profileId !== profileId ||
						lease.priority === "utility"
					) {
						continue;
					}
					holding += 1;
					if (lease.priority === "interactive") interactive += 1;
					else if (lease.priority === "principal") principal += 1;
					else background += 1;
				}
				const queue = queuesByProfile.get(profileId) ?? [];
				for (const waiter of queue) {
					if (waiter.cancelled || waiter.request.priority === "utility") continue;
					if (waiter.request.priority === "interactive") interactive += 1;
					else if (waiter.request.priority === "principal") principal += 1;
					else background += 1;
					if (waitingSince === undefined || waiter.enqueuedAtMs < waitingSince) {
						waitingSince = waiter.enqueuedAtMs;
					}
				}
				return {
					holding,
					demand: {
						interactive,
						principal,
						background,
						...(waitingSince !== undefined ? { waitingSince } : {}),
					},
				};
			});

		return {
			acquireLease,
			recordLimitSignal,
			profileState,
			recordProbeAnswer,
			observePacingWindows,
			setProfileCapacity,
			profileLimitSnapshot,
			syncPeerLimit,
			demandForProfile,
		};
	});
}
