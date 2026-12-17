import { canonicalJson } from "@hudson/protocol/canonical";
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
	maxSlots: 8,
	interactiveReserve: 2,
	projectStaffCap: 3,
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
					"SELECT COUNT(*) AS cnt FROM suspensions WHERE scope = 'host'",
				);
				if ((hostSuspended?.cnt ?? 0) > 0) {
					return [] as AdmissionCandidate[];
				}
				const rows = tx.all<{
					readonly thread_id: string;
					readonly project_id: string | null;
					readonly staff_id: string | null;
					readonly placement_epoch: number;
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
						MAX(d.interactive) AS max_interactive,
						MAX(d.priority) AS max_priority,
						MIN(d.received_ms) AS oldest_ms,
						COUNT(d.seq) AS pending_count,
						SUM(CASE WHEN d.kind IN ('abort', 'write') THEN 0 ELSE 1 END) AS non_free_count
					FROM threads t
					JOIN deliveries d ON d.thread_id = t.thread_id AND d.state = 'pending'
					WHERE t.placement_state = 'here'
						AND t.lifecycle IN ('live', 'active')
						AND (t.retry_after_ms IS NULL OR t.retry_after_ms <= ?)
						AND NOT EXISTS (
							SELECT 1 FROM suspensions s
							WHERE (s.scope = 'thread' AND s.target = t.thread_id)
								OR (t.project_id IS NOT NULL AND s.scope = 'project' AND s.target = t.project_id)
						)
					GROUP BY t.thread_id`,
					nowMs,
				);
				return rows.map(
					(r): AdmissionCandidate => ({
						threadId: r.thread_id,
						projectId: r.project_id,
						staffId: r.staff_id,
						placementEpoch: r.placement_epoch,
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

	const evaluateDiskPressure: RunAdmissionService["evaluateDiskPressure"] = (availableBytes) =>
		Effect.gen(function* () {
			lastAvailableBytes = availableBytes;
			const currentPersisted = yield* store.read((tx) => {
				const row = tx.get<{ readonly reason: string }>(
					"SELECT reason FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'disk_pressure'",
				);
				return row !== undefined;
			});
			diskSuspended = currentPersisted;

			// invariant(M13/disk-pressure): apply hysteresis between lowWaterDiskBytes and highWaterDiskBytes and persist host suspension across restarts.
			if (!diskSuspended && availableBytes < cfg.lowWaterDiskBytes) {
				diskSuspended = true;
				yield* store.write((tx, nowMs) => {
					tx.run(
						`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
						 VALUES('host', '*', 'disk_pressure', ?, 1, ?, ?)
						 ON CONFLICT(scope, target, reason) DO UPDATE SET
						   detail_json = excluded.detail_json,
						   revision = suspensions.revision + 1,
						   updated_ms = excluded.updated_ms`,
						canonicalJson({ availableBytes: availableBytes.toString() }),
						nowMs,
						nowMs,
					);
				});
			} else if (diskSuspended && availableBytes >= cfg.highWaterDiskBytes) {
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
				lowWaterBytes: cfg.lowWaterDiskBytes,
				highWaterBytes: cfg.highWaterDiskBytes,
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

	return {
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
}
