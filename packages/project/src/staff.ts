import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { RefusalSignal } from "./refusals.ts";
import { resolveRoleProfile } from "./roles.ts";

export const STAFF_SEAT_STATES = [
	"proposed",
	"onboarding",
	"rejected",
	"active",
	"paused",
	"replacing",
	"retiring",
	"retired",
	"archived",
] as const;

export type StaffSeatState = (typeof STAFF_SEAT_STATES)[number];

const ALLOWED_SEAT_TRANSITIONS: Readonly<Record<StaffSeatState, readonly StaffSeatState[]>> =
	Object.freeze({
		proposed: ["onboarding", "rejected"],
		onboarding: ["active", "retiring"],
		rejected: [],
		active: ["paused", "retiring", "replacing"],
		paused: ["active", "retiring"],
		replacing: ["active"],
		retiring: ["retired"],
		retired: ["active", "archived"],
		archived: [],
	});

const OFFLINE_REPLACEMENT_MISS_THRESHOLD = 2;
const OFFLINE_REPLACEMENT_WINDOW_MS = 15 * 60_000;
export const DEFAULT_REINSTATE_WINDOW_MS = 30 * 86_400_000;

interface StaffSeatRow {
	readonly id: string;
	readonly role_id: string;
	readonly title: string;
	readonly state: StaffSeatState;
	readonly generation: number;
	readonly thread_id: string | null;
	readonly host_id: string | null;
	readonly pause_owner_id: string | null;
	readonly offline_misses: number;
	readonly offline_since: number | null;
	readonly retired_at: number | null;
	readonly reinstate_until: number | null;
	readonly proposal_json: string;
	readonly version: number;
	readonly created_at: number;
	readonly updated_at: number;
}

function canTransitionSeatState(from: StaffSeatState, to: StaffSeatState): boolean {
	return ALLOWED_SEAT_TRANSITIONS[from].includes(to);
}

function getSeatOrThrow(tx: SqliteSyncTx, seatId: string): StaffSeatRow {
	const row = tx.get<StaffSeatRow>("SELECT * FROM staff_seats WHERE id = ?", seatId);
	if (!row) {
		throw new RefusalSignal("unknown_seat", { detail: `Staff seat ${seatId} does not exist.` });
	}
	return row;
}

function checkAreaExclusivitySync(
	tx: SqliteSyncTx,
	areas: readonly string[],
	forSeatId?: string,
): void {
	for (const rawArea of areas) {
		const area = rawArea.trim().toLowerCase();
		if (area.length === 0) {
			throw new RefusalSignal("invalid_area", { detail: "Area name cannot be empty." });
		}
		const claim = tx.get<{
			readonly area: string;
			readonly seat_id: string;
			readonly status: string;
		}>("SELECT area, seat_id, status FROM area_claims WHERE area = ? AND status = 'active'", area);
		if (claim && claim.seat_id !== forSeatId) {
			throw new RefusalSignal("area_conflict", {
				detail: `Area '${area}' is already claimed by seat ${claim.seat_id}.`,
				current: { area: claim.area, seatId: claim.seat_id, status: claim.status },
			});
		}
	}
}

function claimAreasSync(
	tx: SqliteSyncTx,
	seatId: string,
	areas: readonly string[],
	nowMs: number,
): void {
	checkAreaExclusivitySync(tx, areas, seatId);
	for (const rawArea of areas) {
		const area = rawArea.trim().toLowerCase();
		tx.run(
			`INSERT INTO area_claims(area, seat_id, status, version, claimed_at, updated_at)
			 VALUES(?, ?, 'active', 1, ?, ?)
			 ON CONFLICT(area) DO UPDATE SET seat_id = excluded.seat_id, status = 'active', version = version + 1, updated_at = excluded.updated_at`,
			area,
			seatId,
			nowMs,
			nowMs,
		);
	}
}

function releaseSeatAreasSync(tx: SqliteSyncTx, seatId: string, nowMs: number): void {
	tx.run(
		"UPDATE area_claims SET status = 'released', version = version + 1, updated_at = ? WHERE seat_id = ? AND status = 'active'",
		nowMs,
		seatId,
	);
}

interface ProposeSeatInput {
	readonly audience?: readonly string[];
	readonly seatId: string;
	readonly roleId: string;
	readonly title?: string;
	readonly summary?: string;
	readonly outcome?: string;
	readonly areas?: readonly string[];
	readonly maxSeats?: number;
	readonly hostId?: string;
	readonly nowMs: number;
}

export function proposeSeatSync(tx: SqliteSyncTx, input: ProposeSeatInput): StaffSeatRow {
	const role = resolveRoleProfile(input.roleId, {
		...(input.title !== undefined ? { title: input.title } : {}),
		...(input.summary !== undefined ? { summary: input.summary } : {}),
		...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
		...(input.areas !== undefined ? { areas: input.areas } : {}),
	});
	if (!role) {
		throw new RefusalSignal("invalid_role", {
			detail: `Unknown authored role '${input.roleId}'.`,
		});
	}
	const existing = tx.get<StaffSeatRow>("SELECT * FROM staff_seats WHERE id = ?", input.seatId);
	if (existing) {
		throw new RefusalSignal("conflict", {
			detail: `Staff seat ${input.seatId} already exists.`,
			current: { seatId: existing.id, state: existing.state, version: existing.version },
		});
	}
	const areas = input.areas && input.areas.length > 0 ? input.areas : role.areas;
	checkAreaExclusivitySync(tx, areas, input.seatId);
	if (input.maxSeats !== undefined) {
		const activeCountRow = tx.get<{ readonly cnt: number }>(
			"SELECT COUNT(*) AS cnt FROM staff_seats WHERE state IN ('proposed', 'onboarding', 'active', 'paused', 'replacing')",
		);
		const currentCount = activeCountRow?.cnt ?? 0;
		if (currentCount >= input.maxSeats) {
			throw new RefusalSignal("owner_limit", {
				detail: `Seat limit ${input.maxSeats} reached (${currentCount} seats active/pending).`,
				current: { activeSeats: currentCount, maxSeats: input.maxSeats },
			});
		}
	}
	const proposal = {
		audience: input.audience ?? [],
		roleId: role.id,
		title: input.title ?? role.title,
		areas: [...areas],
		outcome: role.outcome,
		duty: role.duty,
	};
	tx.run(
		`INSERT INTO staff_seats(
			id, role_id, title, state, generation, thread_id, host_id,
			pause_owner_id, offline_misses, offline_since, retired_at, reinstate_until,
			proposal_json, version, created_at, updated_at
		) VALUES(?, ?, ?, 'proposed', 1, NULL, ?, NULL, 0, NULL, NULL, NULL, ?, 1, ?, ?)`,
		input.seatId,
		role.id,
		input.title ?? role.title,
		input.hostId ?? null,
		canonicalJson(proposal),
		input.nowMs,
		input.nowMs,
	);
	return getSeatOrThrow(tx, input.seatId);
}

export function transitionSeatSync(
	tx: SqliteSyncTx,
	input: {
		readonly seatId: string;
		readonly expectedVersion: number;
		readonly toState: StaffSeatState;
		readonly actorId: string;
		readonly actorSeat?: "owner" | "chief" | "manager" | "staff" | "errand" | "system";
		readonly actorSeatId?: string;
		readonly threadId?: string;
		readonly hostId?: string;
		readonly nowMs: number;
		readonly reinstateWindowMs?: number;
		readonly handoverId?: string;
		readonly handoverArtifactRef?: string;
		readonly cancelReplacement?: boolean;
	},
): StaffSeatRow {
	const seat = getSeatOrThrow(tx, input.seatId);
	// invariant(AD-26/Auth): enforce seat role authorization on staff transitions even when a grant carries wildcard allowedOps.
	const isLeadershipSeat =
		input.actorSeat === undefined ||
		input.actorSeat === "owner" ||
		input.actorSeat === "chief" ||
		input.actorSeat === "manager" ||
		input.actorSeat === "system";
	if (!isLeadershipSeat) {
		const isOwnHandoverTransition =
			input.actorSeat === "staff" &&
			input.actorSeatId !== undefined &&
			input.actorSeatId === seat.id &&
			((seat.state === "active" && input.toState === "replacing") ||
				(seat.state === "replacing" &&
					input.toState === "active" &&
					typeof input.handoverId === "string" &&
					input.handoverId.length > 0));
		if (!isOwnHandoverTransition) {
			throw new RefusalSignal("wrong_seat", {
				detail: `Seat role '${input.actorSeat}' is not authorized to transition seat '${seat.id}' to '${input.toState}'.`,
				current: { seatId: seat.id, state: seat.state, version: seat.version },
			});
		}
	}
	if (seat.version !== input.expectedVersion) {
		throw new RefusalSignal("stale_version", {
			detail: `Seat ${seat.id} is at version ${seat.version}, expected ${input.expectedVersion}.`,
			current: { seatId: seat.id, state: seat.state, version: seat.version },
		});
	}
	if (seat.state === "archived" || seat.state === "rejected") {
		throw new RefusalSignal("seat_closed", {
			current: { seatId: seat.id, state: seat.state, version: seat.version },
		});
	}
	if (!canTransitionSeatState(seat.state, input.toState)) {
		throw new RefusalSignal("invalid_transition", {
			detail: `Cannot transition seat ${seat.id} from '${seat.state}' to '${input.toState}'.`,
			current: { seatId: seat.id, state: seat.state, version: seat.version },
		});
	}

	if (seat.state === "paused" && input.toState === "active") {
		const isAuthorizedResumer =
			seat.pause_owner_id === null ||
			seat.pause_owner_id === input.actorId ||
			input.actorSeat === "owner" ||
			input.actorSeat === "chief" ||
			(input.actorSeat === undefined && input.actorId === "owner");
		if (!isAuthorizedResumer) {
			throw new RefusalSignal("wrong_seat", {
				detail: `Only '${seat.pause_owner_id}', owner, or chief may resume seat ${seat.id}.`,
				current: { pauseOwnerId: seat.pause_owner_id },
			});
		}
	}

	if (seat.state === "retired" && input.toState === "active") {
		if (seat.reinstate_until !== null && input.nowMs > seat.reinstate_until) {
			throw new RefusalSignal("reinstate_expired", {
				current: { seatId: seat.id, reinstateUntil: seat.reinstate_until, nowMs: input.nowMs },
			});
		}
	}

	const proposal = JSON.parse(seat.proposal_json) as { readonly areas?: readonly string[] };
	const areas = proposal.areas ?? [];

	let nextGeneration = seat.generation;
	let nextPauseOwner: string | null = seat.pause_owner_id;
	let nextRetiredAt: number | null = seat.retired_at;
	let nextReinstateUntil: number | null = seat.reinstate_until;
	let nextThreadId: string | null = input.threadId ?? seat.thread_id;
	const nextHostId: string | null = input.hostId ?? seat.host_id;

	if (seat.state === "proposed" && input.toState === "onboarding") {
		claimAreasSync(tx, seat.id, areas, input.nowMs);
	}
	if (input.toState === "paused") {
		nextPauseOwner = input.actorId;
	}
	if (input.toState === "active") {
		nextPauseOwner = null;
		nextRetiredAt = null;
		nextReinstateUntil = null;
		if (seat.state === "retired") {
			claimAreasSync(tx, seat.id, areas, input.nowMs);
		}
		if (seat.state === "replacing") {
			if (input.cancelReplacement === true) {
				tx.run(
					"UPDATE handovers SET state = 'cancelled', version = version + 1, updated_at = ? WHERE seat_id = ? AND state = 'open'",
					input.nowMs,
					seat.id,
				);
			} else {
				if (!input.handoverId) {
					throw new RefusalSignal("missing_handover", {
						detail: "Completing seat replacement requires a handoverId.",
					});
				}
				const handover = tx.get<{
					readonly id: string;
					readonly seat_id: string;
					readonly to_generation: number;
					readonly state: string;
					readonly artifact_ref: string | null;
				}>(
					"SELECT id, seat_id, to_generation, state, artifact_ref FROM handovers WHERE id = ?",
					input.handoverId,
				);
				if (
					!handover ||
					handover.seat_id !== seat.id ||
					handover.to_generation !== seat.generation
				) {
					throw new RefusalSignal("invalid_handover", {
						detail: `Handover ${input.handoverId} does not match seat ${seat.id} generation ${seat.generation}.`,
					});
				}
				const artifactRef = input.handoverArtifactRef ?? handover.artifact_ref;
				if (!artifactRef) {
					throw new RefusalSignal("missing_handover_artifact", {
						detail: "Handover artifact reference is required to activate replacement generation.",
					});
				}
				tx.run(
					"UPDATE handovers SET state = 'completed', artifact_ref = ?, version = version + 1, updated_at = ? WHERE id = ?",
					artifactRef,
					input.nowMs,
					handover.id,
				);
			}
		}
	}
	if (input.toState === "replacing") {
		nextGeneration = seat.generation + 1;
		nextThreadId = input.threadId ?? null;
		if (input.handoverId) {
			const reused = tx.get<{
				readonly id: string;
				readonly seat_id: string;
				readonly to_generation: number;
				readonly state: string;
				readonly version: number;
			}>(
				"SELECT id, seat_id, to_generation, state, version FROM handovers WHERE id = ?",
				input.handoverId,
			);
			if (reused) {
				throw new RefusalSignal("conflict", {
					detail: `Handover ${input.handoverId} already exists.`,
					current: {
						handoverId: reused.id,
						seatId: reused.seat_id,
						toGeneration: reused.to_generation,
						state: reused.state,
						version: reused.version,
					},
				});
			}
			tx.run(
				`INSERT INTO handovers(id, seat_id, from_generation, to_generation, state, artifact_ref, summary, version, created_at, updated_at)
				 VALUES(?, ?, ?, ?, 'open', ?, NULL, 1, ?, ?)`,
				input.handoverId,
				seat.id,
				seat.generation,
				nextGeneration,
				input.handoverArtifactRef ?? null,
				input.nowMs,
				input.nowMs,
			);
		}
	}
	if (input.toState === "retired") {
		releaseSeatAreasSync(tx, seat.id, input.nowMs);
		nextRetiredAt = input.nowMs;
		nextReinstateUntil = input.nowMs + (input.reinstateWindowMs ?? DEFAULT_REINSTATE_WINDOW_MS);
	}
	if (input.toState === "archived" || input.toState === "rejected") {
		releaseSeatAreasSync(tx, seat.id, input.nowMs);
	}

	tx.run(
		`UPDATE staff_seats
		 SET state = ?,
			 generation = ?,
			 thread_id = ?,
			 host_id = ?,
			 pause_owner_id = ?,
			 offline_misses = CASE WHEN ? = 'active' THEN 0 ELSE offline_misses END,
			 offline_since = CASE WHEN ? = 'active' THEN NULL ELSE offline_since END,
			 retired_at = ?,
			 reinstate_until = ?,
			 version = version + 1,
			 updated_at = ?
		 WHERE id = ?`,
		input.toState,
		nextGeneration,
		nextThreadId,
		nextHostId,
		nextPauseOwner,
		input.toState,
		input.toState,
		nextRetiredAt,
		nextReinstateUntil,
		input.nowMs,
		seat.id,
	);
	return getSeatOrThrow(tx, seat.id);
}

interface OfflineProbeOutcome {
	readonly seatId: string;
	readonly misses: number;
	readonly offlineForMs: number;
	readonly triggerReplacement: boolean;
}

export function recordSeatOfflineMissSync(
	tx: SqliteSyncTx,
	seatId: string,
	nowMs: number,
): OfflineProbeOutcome {
	const seat = getSeatOrThrow(tx, seatId);
	const nextMisses = seat.offline_misses + 1;
	const offlineSince = seat.offline_since ?? nowMs;
	const offlineForMs = Math.max(0, nowMs - offlineSince);
	tx.run(
		"UPDATE staff_seats SET offline_misses = ?, offline_since = ?, updated_at = ? WHERE id = ?",
		nextMisses,
		offlineSince,
		nowMs,
		seatId,
	);
	const triggerReplacement =
		seat.state === "active" &&
		nextMisses >= OFFLINE_REPLACEMENT_MISS_THRESHOLD &&
		offlineForMs >= OFFLINE_REPLACEMENT_WINDOW_MS;
	return {
		seatId,
		misses: nextMisses,
		offlineForMs,
		triggerReplacement,
	};
}

export type WeeklyReviewAction = "keep" | "coach" | "warn" | "replace";

export function evaluateWeeklyReviewLadder(consecutivePoorWeeks: number): WeeklyReviewAction {
	if (consecutivePoorWeeks <= 0) return "keep";
	if (consecutivePoorWeeks === 1) return "coach";
	if (consecutivePoorWeeks === 2) return "warn";
	return "replace";
}

export function recordSeatWeeklyReviewSync(
	tx: SqliteSyncTx,
	input: { readonly seatId: string; readonly consecutivePoorWeeks: number; readonly nowMs: number },
): {
	readonly seatId: string;
	readonly action: WeeklyReviewAction;
	readonly seatState: StaffSeatState;
} {
	const seat = getSeatOrThrow(tx, input.seatId);
	const action = evaluateWeeklyReviewLadder(input.consecutivePoorWeeks);
	if (action === "replace" && seat.state === "active") {
		recordSeatOfflineMissSync(tx, seat.id, input.nowMs);
	}
	return { seatId: seat.id, action, seatState: seat.state };
}
