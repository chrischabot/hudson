import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { RefusalSignal } from "./refusals.ts";
import {
	evaluateWeeklyReviewLadder,
	recordSeatWeeklyReviewSync,
	type WeeklyReviewAction,
} from "./staff.ts";

const DUTY_DEFER_MS = 5 * 60_000;
const DUTY_MAX_RUNG = 3;

type DutyRung = 0 | 1 | 2 | 3;

interface DutyRow {
	readonly id: string;
	readonly seat_id: string;
	readonly what: string;
	readonly timezone: string;
	readonly working_days_after_period: number;
	readonly evidence_kind: string;
	readonly evidence_prefix: string;
	readonly state: "active" | "paused";
	readonly version: number;
	readonly created_at: number;
}

interface DutyRunRow {
	readonly id: string;
	readonly duty_id: string;
	readonly period_id: string;
	readonly deadline_at: number;
	readonly rung: DutyRung;
	readonly state: "open" | "completed" | "escalated" | "paused";
	readonly deferred_until: number | null;
	readonly evidence_id: string | null;
	readonly version: number;
	readonly created_at: number;
	readonly updated_at: number;
}

function getLocalWeekday(epochMs: number, timezone: string): number {
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone: timezone,
		weekday: "short",
	});
	const day = fmt.format(new Date(epochMs));
	switch (day) {
		case "Sun":
			return 0;
		case "Mon":
			return 1;
		case "Tue":
			return 2;
		case "Wed":
			return 3;
		case "Thu":
			return 4;
		case "Fri":
			return 5;
		case "Sat":
			return 6;
		default:
			return 1;
	}
}

export function computeWorkingDayDeadline(
	periodEndMs: number,
	workingDaysAfterPeriod: number,
	timezone: string,
): number {
	if (!Number.isSafeInteger(workingDaysAfterPeriod) || workingDaysAfterPeriod < 0) {
		throw new RefusalSignal("invalid_deadline", {
			detail: "workingDaysAfterPeriod must be a non-negative integer.",
		});
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(periodEndMs));
	} catch {
		throw new RefusalSignal("invalid_time", {
			detail: `Invalid timezone '${timezone}'.`,
		});
	}
	if (workingDaysAfterPeriod === 0) return periodEndMs;
	let cursor = periodEndMs;
	let counted = 0;
	while (counted < workingDaysAfterPeriod) {
		cursor += 86_400_000;
		const weekday = getLocalWeekday(cursor, timezone);
		if (weekday >= 1 && weekday <= 5) {
			counted += 1;
		}
	}
	return cursor;
}

export function registerDutySync(
	tx: SqliteSyncTx,
	input: {
		readonly id: string;
		readonly seatId: string;
		readonly what: string;
		readonly timezone: string;
		readonly workingDaysAfterPeriod: number;
		readonly evidenceKind: string;
		readonly evidencePrefix: string;
		readonly nowMs: number;
	},
): DutyRow {
	tx.run(
		`INSERT INTO duties(
			id, seat_id, what, timezone, working_days_after_period,
			evidence_kind, evidence_prefix, state, version, created_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, 'active', 1, ?)`,
		input.id,
		input.seatId,
		input.what,
		input.timezone,
		input.workingDaysAfterPeriod,
		input.evidenceKind,
		input.evidencePrefix,
		input.nowMs,
	);
	const created = tx.get<DutyRow>("SELECT * FROM duties WHERE id = ?", input.id);
	if (!created) throw new Error(`Duty ${input.id} missing after insert`);
	return created;
}

export function openDutyRunSync(
	tx: SqliteSyncTx,
	input: {
		readonly runId: string;
		readonly dutyId: string;
		readonly periodId: string;
		readonly periodEndMs: number;
		readonly nowMs: number;
	},
): DutyRunRow {
	const duty = tx.get<DutyRow>("SELECT * FROM duties WHERE id = ?", input.dutyId);
	if (!duty) {
		throw new RefusalSignal("unknown_duty", { detail: `Unknown duty ${input.dutyId}.` });
	}
	const existing = tx.get<DutyRunRow>(
		"SELECT * FROM duty_runs WHERE duty_id = ? AND period_id = ?",
		input.dutyId,
		input.periodId,
	);
	if (existing) return existing;
	const deadlineAt = computeWorkingDayDeadline(
		input.periodEndMs,
		duty.working_days_after_period,
		duty.timezone,
	);
	tx.run(
		`INSERT INTO duty_runs(
			id, duty_id, period_id, deadline_at, rung, state,
			deferred_until, evidence_id, version, created_at, updated_at
		) VALUES(?, ?, ?, ?, 0, 'open', NULL, NULL, 1, ?, ?)`,
		input.runId,
		input.dutyId,
		input.periodId,
		deadlineAt,
		input.nowMs,
		input.nowMs,
	);
	const created = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", input.runId);
	if (!created) throw new Error(`Duty run ${input.runId} missing after insert`);
	return created;
}

interface DutyEscalationOutcome {
	readonly run: DutyRunRow;
	readonly action:
		| "deliver_rung_0"
		| "retry_rung_1"
		| "retry_rung_2"
		| "wake_manager_rung_3"
		| "deferred"
		| "none";
}

export function deferDutyRunSync(tx: SqliteSyncTx, runId: string, nowMs: number): DutyRunRow {
	const run = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", runId);
	if (!run) throw new RefusalSignal("unknown_duty");
	const deferredUntil = nowMs + DUTY_DEFER_MS;
	tx.run(
		"UPDATE duty_runs SET deferred_until = ?, version = version + 1, updated_at = ? WHERE id = ?",
		deferredUntil,
		nowMs,
		runId,
	);
	const updated = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", runId);
	if (!updated) throw new Error(`Duty run ${runId} missing after update`);
	return updated;
}

export function advanceDutyRungSync(
	tx: SqliteSyncTx,
	runId: string,
	nowMs: number,
): DutyEscalationOutcome {
	const run = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", runId);
	if (!run) throw new RefusalSignal("unknown_duty");
	if (run.state !== "open") {
		return { run, action: "none" };
	}
	if (run.deferred_until !== null && nowMs < run.deferred_until) {
		return { run, action: "deferred" };
	}
	const nextRung = Math.min(DUTY_MAX_RUNG, run.rung + 1) as DutyRung;
	const nextState = nextRung === 3 ? "escalated" : "open";
	tx.run(
		"UPDATE duty_runs SET rung = ?, state = ?, deferred_until = NULL, version = version + 1, updated_at = ? WHERE id = ?",
		nextRung,
		nextState,
		nowMs,
		runId,
	);
	const updated = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", runId);
	if (!updated) throw new Error(`Duty run ${runId} missing after update`);
	const action =
		nextRung === 1 ? "retry_rung_1" : nextRung === 2 ? "retry_rung_2" : "wake_manager_rung_3";
	return { run: updated, action };
}

export function completeDutyRunSync(
	tx: SqliteSyncTx,
	input: {
		readonly runId: string;
		readonly evidenceId: string;
		readonly evidenceKind: string;
		readonly evidenceTitle: string;
		readonly evidenceProducedAt: number;
		readonly periodStartMs: number;
		readonly nowMs: number;
	},
): DutyRunRow {
	const run = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", input.runId);
	if (!run) throw new RefusalSignal("unknown_duty");
	const duty = tx.get<DutyRow>("SELECT * FROM duties WHERE id = ?", run.duty_id);
	if (!duty) throw new RefusalSignal("unknown_duty");

	if (input.evidenceProducedAt < input.periodStartMs) {
		throw new RefusalSignal("stale_duty_evidence", {
			detail: "Duty evidence predates the current duty period.",
			current: { periodStartMs: input.periodStartMs, evidenceProducedAt: input.evidenceProducedAt },
		});
	}
	if (
		input.evidenceKind !== duty.evidence_kind ||
		!input.evidenceTitle.startsWith(duty.evidence_prefix)
	) {
		throw new RefusalSignal("duty_evidence_mismatch", {
			detail: `Expected evidence kind '${duty.evidence_kind}' with prefix '${duty.evidence_prefix}'.`,
			current: { expectedKind: duty.evidence_kind, expectedPrefix: duty.evidence_prefix },
		});
	}
	tx.run(
		"UPDATE duty_runs SET state = 'completed', evidence_id = ?, version = version + 1, updated_at = ? WHERE id = ?",
		input.evidenceId,
		input.nowMs,
		input.runId,
	);
	const updated = tx.get<DutyRunRow>("SELECT * FROM duty_runs WHERE id = ?", input.runId);
	if (!updated) throw new Error(`Duty run ${input.runId} missing after update`);
	return updated;
}

interface DueDutyAdvanceResult {
	readonly runId: string;
	readonly dutyId: string;
	readonly seatId: string;
	readonly action: DutyEscalationOutcome["action"];
	readonly weeklyAction: WeeklyReviewAction | null;
}

export function advanceDueDutyRunsSync(
	tx: SqliteSyncTx,
	nowMs: number,
	targetId = "project",
): readonly DueDutyAdvanceResult[] {
	const hasDutyRuns =
		tx.get<{ readonly ok: number }>(
			"SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'duty_runs'",
		) !== undefined;
	if (!hasDutyRuns) return [];
	const dueRuns = tx.all<{ readonly id: string; readonly duty_id: string }>(
		`SELECT id, duty_id FROM duty_runs
		 WHERE state = 'open' AND deadline_at <= ? AND (deferred_until IS NULL OR deferred_until <= ?)
		 ORDER BY deadline_at ASC, id ASC LIMIT 16`,
		nowMs,
		nowMs,
	);
	if (dueRuns.length === 0) return [];
	const hasWakeItems =
		tx.get<{ readonly ok: number }>(
			"SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'wake_items'",
		) !== undefined;
	const results: DueDutyAdvanceResult[] = [];
	for (const candidate of dueRuns) {
		const outcome = advanceDutyRungSync(tx, candidate.id, nowMs);
		if (outcome.action === "none" || outcome.action === "deferred") continue;
		const duty = tx.get<DutyRow>("SELECT * FROM duties WHERE id = ?", candidate.duty_id);
		if (!duty) continue;
		let weeklyAction: WeeklyReviewAction | null = null;
		if (outcome.action === "wake_manager_rung_3") {
			const escalatedCount =
				tx.get<{ readonly cnt: number }>(
					`SELECT COUNT(*) AS cnt FROM duty_runs dr
					 JOIN duties d ON d.id = dr.duty_id
					 WHERE d.seat_id = ? AND dr.state = 'escalated'`,
					duty.seat_id,
				)?.cnt ?? 1;
			const hasSeats =
				tx.get<{ readonly ok: number }>(
					"SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'staff_seats'",
				) !== undefined;
			const hasSeatRow =
				hasSeats &&
				tx.get<{ readonly ok: number }>(
					"SELECT 1 AS ok FROM staff_seats WHERE id = ?",
					duty.seat_id,
				) !== undefined;
			weeklyAction = hasSeatRow
				? recordSeatWeeklyReviewSync(tx, {
						seatId: duty.seat_id,
						consecutivePoorWeeks: escalatedCount,
						nowMs,
					}).action
				: evaluateWeeklyReviewLadder(escalatedCount);
		}
		if (hasWakeItems && outcome.action === "wake_manager_rung_3") {
			const existingSeq = tx.get<{ readonly max_seq: number | null }>(
				"SELECT MAX(seq) AS max_seq FROM wake_items",
			)?.max_seq;
			const nextSeq = (existingSeq ?? 0) + 1;
			const payload = canonicalJson({
				kind: "duty_failed",
				runId: outcome.run.id,
				dutyId: duty.id,
				seatId: duty.seat_id,
				rung: outcome.run.rung,
				weeklyAction,
			});
			const already = tx.get<{ readonly ok: number }>(
				"SELECT 1 AS ok FROM wake_items WHERE target_id = ? AND kind = 'duty_failed' AND payload_json = ?",
				targetId,
				payload,
			);
			if (!already) {
				tx.run(
					"INSERT INTO wake_items(seq, target_id, kind, urgency, state, batch_id, payload_json, created_at) VALUES(?, ?, 'duty_failed', 'expedite', 'held', NULL, ?, ?)",
					nextSeq,
					targetId,
					payload,
					nowMs,
				);
			}
		}
		results.push({
			runId: outcome.run.id,
			dutyId: duty.id,
			seatId: duty.seat_id,
			action: outcome.action,
			weeklyAction,
		});
	}
	return results;
}
