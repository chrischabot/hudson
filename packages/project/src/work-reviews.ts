import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";
import type { WorkItemRow } from "./work.ts";

const reviewSlot = (alias: string) =>
	`coalesce((SELECT s.slot FROM work_review_slots s WHERE s.assignment_id=${alias}.id),1)`;

export function runnerReviewAssignment(
	tx: SqliteReadSyncTx,
	assignmentId: string,
	thread: string,
	host: string,
	epoch: number,
	missionGeneration: number,
) {
	return tx.get<{
		id: string;
		work_item_id: string;
		revision: number;
		run_id: string;
		evidence_id: string;
		reviewer_seat_id: string;
		reviewer_generation: number;
		artifact_digest: string;
		bytes: string | null;
		producer_thread_id: string;
		producer_entry_id: string;
		locator: string;
	}>(
		`SELECT a.*,blob.bytes,e.locator,e.producer_thread_id,e.producer_entry_id FROM work_review_assignments a
	JOIN work_items w ON w.id=a.work_item_id AND w.revision=a.revision AND w.run_id=a.run_id AND w.status='in_progress'
	JOIN work_evidence e ON e.id=a.evidence_id AND e.digest=a.artifact_digest AND e.verified=1 AND e.producer_thread_id<>a.reviewer_thread_id
	LEFT JOIN work_artifact_contents blob ON blob.evidence=e.id
	JOIN staff_seats s ON s.id=a.reviewer_seat_id AND s.generation=a.reviewer_generation AND s.thread_id=a.reviewer_thread_id AND s.state='active'
	JOIN mission_placements p ON p.thread_id=s.thread_id AND p.host_id=s.host_id
	JOIN barrier_members r ON r.child_thread_id=s.thread_id AND r.expected_epoch=p.epoch AND r.terminal_state IS NULL AND json_extract(r.contract_json,'$.standingSeat.id')=s.id AND json_extract(r.contract_json,'$.standingSeat.generation')=s.generation
	JOIN barriers b ON b.id=r.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation AND m.current=1 AND m.state IN ('reserved','running','waiting')
	WHERE a.id=? AND s.thread_id=? AND p.host_id=? AND p.epoch=? AND m.generation=?
	AND EXISTS(SELECT 1 FROM barrier_members author JOIN barriers ab ON ab.id=author.barrier_id WHERE author.child_run_id=a.run_id AND author.child_thread_id=e.producer_thread_id AND ab.mission_id=m.id AND ab.generation=m.generation)
	AND a.rowid=(SELECT max(o.rowid) FROM work_review_assignments o WHERE o.work_item_id=w.id AND o.revision=w.revision AND ${reviewSlot("o")}=${reviewSlot("a")})
	AND e.rowid=(SELECT max(rowid) FROM work_evidence WHERE work_item_id=w.id AND work_revision=w.revision)`,
		assignmentId,
		thread,
		host,
		epoch,
		missionGeneration,
	);
}
interface ReviewAssignment {
	readonly id: string;
	readonly reviewer_seat_id: string;
	readonly artifact_digest: string;
	readonly evidence_id: string;
	readonly slot: number;
}

export const reviewSlotsNeeded = (tx: SqliteReadSyncTx, item: WorkItemRow): number =>
	tx.get<{ n: number | null }>(
		`SELECT max(${reviewSlot("a")}) AS n FROM work_review_assignments a WHERE a.work_item_id=? AND a.revision=?`,
		item.id,
		item.revision,
	)?.n ?? 0;

export function reviewAssignments(
	tx: SqliteReadSyncTx,
	item: WorkItemRow,
): readonly ReviewAssignment[] {
	return tx.all<ReviewAssignment>(
		`SELECT a.*,${reviewSlot("a")} AS slot FROM work_review_assignments a JOIN work_evidence e ON a.evidence_id=e.id
		JOIN staff_seats reviewer ON reviewer.id=a.reviewer_seat_id AND reviewer.generation=a.reviewer_generation
			AND reviewer.thread_id=a.reviewer_thread_id AND reviewer.state='active'
		WHERE a.work_item_id=?1 AND a.revision=?2
			AND a.rowid=(SELECT MAX(o.rowid) FROM work_review_assignments o WHERE o.work_item_id=?1 AND o.revision=?2 AND ${reviewSlot("o")}=${reviewSlot("a")})
			AND e.rowid=(SELECT MAX(rowid) FROM work_evidence WHERE work_item_id=?1 AND work_revision=?2)
			AND a.run_id=?3 AND e.verified=1 AND a.artifact_digest=e.digest AND reviewer.id<>?4
			AND reviewer.thread_id<>e.producer_thread_id ORDER BY slot`,
		item.id,
		item.revision,
		item.run_id,
		item.assignee_seat_id,
	);
}

const ReviewSlot = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }));

export function assignWorkReview(
	tx: SqliteSyncTx,
	item: WorkItemRow,
	args: Record<string, unknown>,
	id: string,
) {
	if (
		!item.run_id ||
		args.workRevision !== item.revision ||
		typeof args.reviewerSeatId !== "string" ||
		item.assignee_seat_id === args.reviewerSeatId ||
		item.status !== "in_progress"
	)
		throw new RefusalSignal("invalid_review");
	const evidence = tx.get<{
		id: string;
		digest: string;
		verified: number;
		producer_thread_id: string;
	}>(
		"SELECT * FROM work_evidence WHERE work_item_id=? AND work_revision=? ORDER BY rowid DESC LIMIT 1",
		item.id,
		item.revision,
	);
	if (!evidence?.verified || evidence.id !== args.evidenceId || evidence.digest !== args.digest)
		throw new RefusalSignal("stale_evidence");
	const reviewer = tx.get<{ generation: number; thread_id: string }>(
		"SELECT generation,thread_id FROM staff_seats WHERE id=? AND state='active' AND thread_id IS NOT NULL",
		args.reviewerSeatId,
	);
	if (!reviewer || reviewer.thread_id === evidence.producer_thread_id)
		throw new RefusalSignal("invalid_review");
	const slot = Schema.decodeUnknownOption(ReviewSlot)(args.slot ?? 1);
	if (slot._tag === "None" || slot.value > reviewSlotsNeeded(tx, item) + 1)
		throw new RefusalSignal("invalid_review", { detail: "Number review slots from 1, in order." });
	if (
		reviewAssignments(tx, item).some(
			(other) => other.slot !== slot.value && other.reviewer_seat_id === args.reviewerSeatId,
		)
	)
		throw new RefusalSignal("invalid_review", {
			detail: "Each review slot needs its own reviewer.",
		});
	tx.run("INSERT INTO work_review_slots VALUES(?,?)", id, slot.value);
	tx.run(
		"INSERT INTO work_review_assignments VALUES(?,?,?,?,?,?,?,?,?)",
		id,
		item.id,
		item.revision,
		item.run_id,
		evidence.id,
		evidence.digest,
		args.reviewerSeatId,
		reviewer.generation,
		reviewer.thread_id,
	);
}

function ensureReviewerRetirementsTable(tx: SqliteSyncTx): void {
	tx.run(
		"CREATE TABLE IF NOT EXISTS reviewer_retirements(reviewer_thread_id TEXT PRIMARY KEY,author_thread_id TEXT NOT NULL,mission_id TEXT NOT NULL,generation INTEGER NOT NULL,work_item_id TEXT,retired_ms INTEGER NOT NULL,reopened_ms INTEGER) STRICT",
	);
}

export function autoRetireReviewerOnVerdict(
	tx: SqliteSyncTx,
	reviewerThreadId: string,
	authorThreadId: string,
	missionId: string,
	generation: number,
	nowMs: number,
): { readonly retired: boolean; readonly reason?: string } {
	const authorSeat =
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='staff_seats'") !== undefined
			? tx.get<{ readonly state: string }>(
					"SELECT state FROM staff_seats WHERE thread_id=? ORDER BY generation DESC LIMIT 1",
					authorThreadId,
				)
			: undefined;
	if (authorSeat && (authorSeat.state === "retired" || authorSeat.state === "archived")) {
		return { retired: false, reason: "caller_retired" };
	}
	const authorMission =
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='missions'") !== undefined
			? tx.get<{ readonly state: string }>(
					"SELECT state FROM missions WHERE id=? AND generation=? AND current=1",
					missionId,
					generation,
				)
			: undefined;
	if (authorMission && ["cancelled", "settled", "superseded"].includes(authorMission.state)) {
		return { retired: false, reason: "caller_settled" };
	}
	ensureReviewerRetirementsTable(tx);
	tx.run(
		`INSERT INTO reviewer_retirements(reviewer_thread_id,author_thread_id,mission_id,generation,work_item_id,retired_ms,reopened_ms)
		 VALUES(?,?,?,?,NULL,?,NULL)
		 ON CONFLICT(reviewer_thread_id) DO UPDATE SET
			author_thread_id=excluded.author_thread_id,
			mission_id=excluded.mission_id,
			generation=excluded.generation,
			work_item_id=excluded.work_item_id,
			retired_ms=excluded.retired_ms,
			reopened_ms=NULL`,
		reviewerThreadId,
		authorThreadId,
		missionId,
		generation,
		nowMs,
	);
	if (
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='staff_seats'") !== undefined
	) {
		tx.run(
			"UPDATE staff_seats SET state='retired', retired_at=?, updated_at=?, version=version+1 WHERE thread_id=? AND state='active'",
			nowMs,
			nowMs,
			reviewerThreadId,
		);
	}
	return { retired: true };
}
