import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { computeProportionalDiskThresholds } from "@hudson/store/volume";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HostStoreError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

export interface AdmissionConfig {
	readonly maxSlots: number;
	readonly interactiveReserve: number;
	readonly projectStaffCap: number;
	readonly ageingWindowMs: number;
	readonly lowWaterDiskBytes: bigint;
	readonly highWaterDiskBytes: bigint;
	readonly inhibitorGraceMs: number;
}

const DEFAULT_ADMISSION_CONFIG: AdmissionConfig = Object.freeze({
	maxSlots: 64,
	interactiveReserve: 4,
	projectStaffCap: 32,
	ageingWindowMs: 60_000,
	lowWaterDiskBytes: 512n * 1024n * 1024n,
	highWaterDiskBytes: 1024n * 1024n * 1024n,
	inhibitorGraceMs: 30_000,
});

interface AdmissionCandidate {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly staffId: string | null;
	readonly placementEpoch: number;
	readonly directoryPath?: string;
	readonly interactive: boolean;
	readonly slotFreeOnly: boolean;
	readonly oldestPendingMs: number;
	readonly pendingCount: number;
	readonly priority: number;
}

interface RankedAdmissionCandidate extends AdmissionCandidate {
	readonly effectiveScore: number;
}

interface AdmittedSlot {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly interactive: boolean;
	readonly slotFree: boolean;
	readonly placementEpoch: number;
	readonly chargedAtMs: number;
}

interface DiskPressureState {
	readonly suspended: boolean;
	readonly availableBytes: bigint;
	readonly lowWaterBytes: bigint;
	readonly highWaterBytes: bigint;
	readonly floorBytes: bigint;
	readonly tier: "ok" | "low" | "floor";
}

interface PowerInhibitorState {
	readonly active: boolean;
	readonly activeRuns: number;
	readonly activeTransfers: number;
	readonly graceUntilMs: number | null;
}

export interface RunAdmissionService {
	readonly selectCandidates: () => Effect.Effect<
		readonly RankedAdmissionCandidate[],
		HostStoreError
	>;
	readonly tryAdmit: (
		candidate: AdmissionCandidate,
		loadRunner: () => Effect.Effect<void, unknown>,
	) => Effect.Effect<
		| { readonly admitted: true; readonly slot: AdmittedSlot }
		| { readonly admitted: false; readonly reason: string },
		HostStoreError
	>;
	readonly releaseSlot: (threadId: string) => Effect.Effect<void>;
	readonly activeSlots: () => readonly AdmittedSlot[];
	readonly evaluateDiskPressure: (
		availableBytes: bigint,
		totalBytes?: bigint,
	) => Effect.Effect<DiskPressureState, HostStoreError>;
	readonly setDraining: (draining: boolean) => void;
	readonly beginTransferInhibit: (transferId: string) => Effect.Effect<void>;
	readonly endTransferInhibit: (transferId: string) => Effect.Effect<void>;
	readonly powerInhibitorState: () => Effect.Effect<PowerInhibitorState>;
}

function rankAdmissionCandidates(
	candidates: readonly AdmissionCandidate[],
	nowMs: number,
	ageingWindowMs: number,
): readonly RankedAdmissionCandidate[] {
	const ranked = candidates.map((c): RankedAdmissionCandidate => {
		const ageMs = Math.max(0, nowMs - c.oldestPendingMs);
		const ageBoost = ageingWindowMs > 0 ? Math.floor(ageMs / ageingWindowMs) * 5 : 0;
		const interactiveBoost = c.interactive ? 1000 : 0;
		const effectiveScore = interactiveBoost + c.priority * 10 + ageBoost;
		return { ...c, effectiveScore };
	});
	ranked.sort((a, b) => {
		if (b.effectiveScore !== a.effectiveScore) return b.effectiveScore - a.effectiveScore;
		if (a.oldestPendingMs !== b.oldestPendingMs) return a.oldestPendingMs - b.oldestPendingMs;
		return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
	});
	return ranked;
}

const storeAdmissions = new WeakMap<HostStoreWorkerService, RunAdmissionService>();

export function getRunAdmissionForStore(
	store: HostStoreWorkerService,
	config: Partial<AdmissionConfig> = {},
): RunAdmissionService {
	let service = storeAdmissions.get(store);
	if (!service) {
		service = makeRunAdmission(store, config);
		storeAdmissions.set(store, service);
	}
	return service;
}

export function makeRunAdmission(
	store: HostStoreWorkerService,
	config: Partial<AdmissionConfig> = {},
): RunAdmissionService {
	const cfg: AdmissionConfig = { ...DEFAULT_ADMISSION_CONFIG, ...config };
	const slots = new Map<string, AdmittedSlot>();
	const activeTransfers = new Set<string>();
	let draining = false;
	let diskSuspended = false;
	let lastAvailableBytes = cfg.highWaterDiskBytes;
	let graceUntilMs: number | null = null;

	// invariant(M13/disk-pressure): hydrate persisted host disk_pressure suspension on startup so restart immediately blocks admission without waiting for a new sample.
	if (!store.connection.isClosed()) {
		try {
			const persisted = store.connection.rawDatabase
				.query<{ readonly detail_json: string }, []>(
					"SELECT detail_json FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'disk_pressure'",
				)
				.get();
			if (persisted !== null) {
				diskSuspended = true;
				try {
					const parsed = JSON.parse(persisted.detail_json) as {
						readonly availableBytes?: string;
					};
					if (typeof parsed.availableBytes === "string") {
						lastAvailableBytes = BigInt(parsed.availableBytes);
					}
				} catch {}
			}
		} catch {}
	}

	const countChargedSlots = (): number => {
		let count = 0;
		for (const s of slots.values()) {
			if (!s.slotFree) count += 1;
		}
		return count;
	};

	const countProjectStaffSlots = (projectId: string): number => {
		let count = 0;
		for (const s of slots.values()) {
			if (!s.slotFree && s.projectId === projectId) count += 1;
		}
		return count;
	};

	const selectCandidates: RunAdmissionService["selectCandidates"] = () =>
		Effect.gen(function* () {
			if (draining) return [];
			const nowMs = yield* Clock.currentTimeMillis;
			const raw = yield* store.read((tx) => {
				const hostSuspended = tx.get<{ readonly cnt: number }>(
					"SELECT COUNT(*) AS cnt FROM suspensions WHERE scope = 'host' AND target = '*' AND reason <> 'disk_pressure'",
				);
				if ((hostSuspended?.cnt ?? 0) > 0) {
					return [] as AdmissionCandidate[];
				}
				const rows = tx.all<{
					readonly thread_id: string;
					readonly project_id: string | null;
					readonly staff_id: string | null;
					readonly placement_epoch: number;
					readonly directory_path: string;
					readonly max_interactive: number;
					readonly max_priority: number;
					readonly oldest_ms: number;
					readonly pending_count: number;
					readonly non_free_count: number;
				}>(
					`SELECT
						t.thread_id,
						t.project_id,
						t.staff_id,
						t.placement_epoch,
						t.directory_path,
						COALESCE(MAX(d.interactive), 0) AS max_interactive,
						COALESCE(MAX(d.priority), 0) AS max_priority,
						COALESCE(MIN(d.received_ms), w.wake_at_ms, t.updated_ms) AS oldest_ms,
						COUNT(d.seq) AS pending_count,
						CASE
							WHEN COUNT(d.seq) = 0 THEN 1
							ELSE SUM(CASE WHEN d.kind IN ('abort', 'write') THEN 0 ELSE 1 END)
						END AS non_free_count
					FROM threads t
					LEFT JOIN runner_deadlines w ON w.thread_id = t.thread_id AND w.placement_epoch = t.placement_epoch
					LEFT JOIN deliveries d ON d.thread_id = t.thread_id AND d.state = 'pending'
					WHERE t.placement_state = 'here'
						AND t.lifecycle IN ('active', 'live', 'parked')
						AND (t.retry_after_ms IS NULL OR t.retry_after_ms <= ?)
						AND NOT EXISTS (
							SELECT 1 FROM suspensions s
							WHERE (s.scope = 'thread' AND s.target = t.thread_id)
								OR (t.project_id IS NOT NULL AND s.scope = 'project' AND s.target = t.project_id)
						)
						AND (
							EXISTS (SELECT 1 FROM deliveries d2 WHERE d2.thread_id = t.thread_id AND d2.state = 'pending')
							OR ((w.wake_at_ms <= ? OR t.retry_after_ms IS NOT NULL)
								AND NOT EXISTS (SELECT 1 FROM runners r WHERE r.thread_id = t.thread_id AND r.state IN ('spawning', 'connected', 'detached')))
						)
					GROUP BY t.thread_id`,
					nowMs,
					nowMs,
				);
				return rows.map(
					(r): AdmissionCandidate => ({
						threadId: r.thread_id,
						projectId: r.project_id,
						staffId: r.staff_id,
						placementEpoch: r.placement_epoch,
						directoryPath: r.directory_path,
						interactive: r.max_interactive === 1,
						slotFreeOnly: r.non_free_count === 0,
						oldestPendingMs: r.oldest_ms,
						pendingCount: r.pending_count,
						priority: r.max_priority,
					}),
				);
			});
			return rankAdmissionCandidates(raw, nowMs, cfg.ageingWindowMs);
		});

	const tryAdmit: RunAdmissionService["tryAdmit"] = (candidate, loadRunner) =>
		Effect.gen(function* () {
			if (draining) {
				return { admitted: false as const, reason: "shutting_down" };
			}
			if (!candidate.slotFreeOnly) {
				if (!diskSuspended) {
					const persistedDiskPressure = yield* store.read((tx) => {
						const row = tx.get<{ readonly reason: string }>(
							"SELECT reason FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'disk_pressure'",
						);
						return row !== undefined;
					});
					if (persistedDiskPressure) {
						diskSuspended = true;
					}
				}
				if (diskSuspended) {
					return { admitted: false as const, reason: "disk_pressure" };
				}
			}
			const existing = slots.get(candidate.threadId);
			if (existing) {
				return { admitted: true as const, slot: existing };
			}

			const nowMs = yield* Clock.currentTimeMillis;

			if (!candidate.slotFreeOnly) {
				const used = countChargedSlots();
				const maxAllowed = candidate.interactive
					? cfg.maxSlots
					: Math.max(0, cfg.maxSlots - cfg.interactiveReserve);
				if (used >= maxAllowed) {
					return { admitted: false as const, reason: "slot_limit" };
				}
				if (candidate.projectId !== null && !candidate.interactive) {
					const projUsed = countProjectStaffSlots(candidate.projectId);
					if (projUsed >= cfg.projectStaffCap) {
						return { admitted: false as const, reason: "project_staff_cap" };
					}
				}
			}

			const slot: AdmittedSlot = {
				threadId: candidate.threadId,
				projectId: candidate.projectId,
				interactive: candidate.interactive,
				slotFree: candidate.slotFreeOnly,
				placementEpoch: candidate.placementEpoch,
				chargedAtMs: nowMs,
			};

			// invariant(M13/admission): charge slot BEFORE invoking loadRunner and unwind charge on any failure so concurrent passes never oversubscribe.
			slots.set(candidate.threadId, slot);
			graceUntilMs = null;

			const loadExit = yield* Effect.exit(loadRunner());
			if (loadExit._tag === "Failure") {
				slots.delete(candidate.threadId);
				return { admitted: false as const, reason: "load_failed" };
			}
			return { admitted: true as const, slot };
		});

	const releaseSlot: RunAdmissionService["releaseSlot"] = (threadId) =>
		Effect.gen(function* () {
			slots.delete(threadId);
			if (slots.size === 0 && activeTransfers.size === 0) {
				const nowMs = yield* Clock.currentTimeMillis;
				graceUntilMs = nowMs + cfg.inhibitorGraceMs;
			}
		});

	const explicitThresholds =
		config.lowWaterDiskBytes !== undefined || config.highWaterDiskBytes !== undefined;
	const resolveStoreVolumeTotalBytes = (): bigint | undefined => {
		if (store.connection.isClosed()) return undefined;
		const dbFile = store.connection.rawDatabase.filename;
		if (!dbFile || dbFile === ":memory:") return undefined;
		try {
			const stats = statfsSync(dirname(dbFile), { bigint: true });
			return stats.blocks * stats.bsize;
		} catch {
			return undefined;
		}
	};

	const evaluateDiskPressure: RunAdmissionService["evaluateDiskPressure"] = (
		availableBytes,
		totalBytes,
	) =>
		Effect.gen(function* () {
			lastAvailableBytes = availableBytes;
			const currentPersisted = yield* store.read((tx) => {
				const row = tx.get<{ readonly reason: string }>(
					"SELECT reason FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'disk_pressure'",
				);
				return row !== undefined;
			});
			diskSuspended = currentPersisted;

			const effectiveTotal =
				totalBytes !== undefined && totalBytes > 0n
					? totalBytes
					: explicitThresholds
						? undefined
						: resolveStoreVolumeTotalBytes();
			const proportional =
				effectiveTotal !== undefined && effectiveTotal > 0n
					? computeProportionalDiskThresholds(effectiveTotal)
					: undefined;
			const effectiveFloor = proportional ? proportional.floorBytes : cfg.lowWaterDiskBytes;
			const effectiveLow = proportional ? proportional.lowWaterBytes : cfg.lowWaterDiskBytes;
			const effectiveHigh = proportional
				? proportional.floorBytes * 2n < proportional.lowWaterBytes
					? proportional.floorBytes * 2n
					: proportional.lowWaterBytes
				: cfg.highWaterDiskBytes;
			const tier: DiskPressureState["tier"] =
				availableBytes < effectiveFloor ? "floor" : availableBytes < effectiveLow ? "low" : "ok";

			// invariant(M13/disk-pressure): apply hysteresis between low/floor and recovery threshold and persist host suspension across restarts.
			if (!diskSuspended && availableBytes < effectiveFloor) {
				diskSuspended = true;
				yield* store.write((tx, nowMs) => {
					tx.run(
						`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
						 VALUES('host', '*', 'disk_pressure', ?, 1, ?, ?)
						 ON CONFLICT(scope, target, reason) DO UPDATE SET
						   detail_json = excluded.detail_json,
						   revision = suspensions.revision + 1,
						   updated_ms = excluded.updated_ms`,
						canonicalJson({ availableBytes: availableBytes.toString(), tier }),
						nowMs,
						nowMs,
					);
				});
			} else if (diskSuspended && availableBytes >= effectiveHigh) {
				diskSuspended = false;
				yield* store.write((tx) => {
					tx.run(
						"DELETE FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'disk_pressure'",
					);
				});
			}

			return {
				suspended: diskSuspended,
				availableBytes: lastAvailableBytes,
				lowWaterBytes: effectiveLow,
				highWaterBytes: effectiveHigh,
				floorBytes: effectiveFloor,
				tier,
			};
		});

	const beginTransferInhibit: RunAdmissionService["beginTransferInhibit"] = (transferId) =>
		Effect.sync(() => {
			activeTransfers.add(transferId);
			graceUntilMs = null;
		});

	const endTransferInhibit: RunAdmissionService["endTransferInhibit"] = (transferId) =>
		Effect.gen(function* () {
			activeTransfers.delete(transferId);
			if (slots.size === 0 && activeTransfers.size === 0) {
				const nowMs = yield* Clock.currentTimeMillis;
				graceUntilMs = nowMs + cfg.inhibitorGraceMs;
			}
		});

	const powerInhibitorState: RunAdmissionService["powerInhibitorState"] = () =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const active =
				slots.size > 0 ||
				activeTransfers.size > 0 ||
				(graceUntilMs !== null && nowMs < graceUntilMs);
			return {
				active,
				activeRuns: slots.size,
				activeTransfers: activeTransfers.size,
				graceUntilMs,
			};
		});

	const service: RunAdmissionService = {
		selectCandidates,
		tryAdmit,
		releaseSlot,
		activeSlots: () => [...slots.values()],
		evaluateDiskPressure,
		setDraining: (value) => {
			draining = value;
		},
		beginTransferInhibit,
		endTransferInhibit,
		powerInhibitorState,
	};
	storeAdmissions.set(store, service);
	return service;
}

const idleLoopWakes = new WeakMap<HostStoreWorkerService, () => void>();

export function registerIdleLoopWake(store: HostStoreWorkerService, wake: () => void): void {
	idleLoopWakes.set(store, wake);
}

export function wakeIdleLoop(store: HostStoreWorkerService): void {
	idleLoopWakes.get(store)?.();
}
