import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { openOrFoldDecisionSync } from "./decisions.ts";
import type { ApplyRequest } from "./home.ts";
import { answerAgentQuestion } from "./mission-plan.ts";
import { applyMissionCommand, closeMissionEscalations, type MissionRow } from "./missions.ts";
import { RefusalSignal } from "./refusals.ts";
import { narrowAudience } from "./signals.ts";

function routeMissionIncident(
	tx: SqliteSyncTx,
	mission: MissionRow,
	key: string,
	reason: string,
	evidence: string,
	now: number,
) {
	if (!mission.current || !["reserved", "waiting", "running"].includes(mission.state)) return;
	const payload = canonicalJson({
		missionId: mission.id,
		generation: mission.generation,
		reason,
		evidence,
	});
	tx.run(
		"INSERT INTO mission_outbox(event_key,mission_id,generation,kind,target_thread_id,payload_json,digest,state,due_ms) VALUES(?,?,?,'incident',?,?,?,'ready',?) ON CONFLICT DO NOTHING",
		key,
		mission.id,
		mission.generation,
		mission.mission_thread_id,
		payload,
		sha256Hex(payload),
		now,
	);
}
export function escalateMission(
	tx: SqliteSyncTx,
	id: string,
	generation: number,
	reason: "stalled" | "verification_failed",
	evidence: string,
	now: number,
	context?:
		| { at: number; activeSilenceMs: number; assignments: number }
		| { source: string; occurrence: string },
) {
	const mission = tx.get<MissionRow>(
		"SELECT * FROM missions WHERE id=? AND generation=? AND current=1 AND state IN ('running','reserved','waiting')",
		id,
		generation,
	);
	if (!mission) throw new RefusalSignal("stale_version");
	const key = sha256Hex(canonicalJson([id, generation, reason, evidence]));
	const verified = reason === "verification_failed";
	const brief = String(JSON.parse(mission.brief_json).brief);
	const reviewed = tx.get("SELECT 1 FROM sqlite_schema WHERE name='work_reviews'")
		? tx.get<{ summary: string; digest: string; verifiedAt: number }>(
				"SELECT w.title AS summary,e.digest,r.updated_at AS verifiedAt FROM mission_work_items mw JOIN work_items w ON w.id=mw.work JOIN work_review_assignments a ON a.work_item_id=w.id AND a.revision=w.revision JOIN work_evidence e ON e.id=a.evidence_id AND e.verified=1 AND e.digest=a.artifact_digest JOIN work_reviews r ON r.assignment_id=a.id AND r.disposition IN ('approved','approved_with_caveats') WHERE mw.mission=? AND mw.generation=? AND a.reviewer_thread_id<>e.producer_thread_id AND a.evidence_id=(SELECT id FROM work_evidence WHERE work_item_id=w.id AND work_revision=w.revision ORDER BY rowid DESC LIMIT 1) ORDER BY r.updated_at DESC,r.rowid DESC LIMIT 1",
				id,
				generation,
			)
		: undefined;
	const terminal = tx.get<{ summary: string; digest: string; verifiedAt: number }>(
		"SELECT json_extract(bm.result_json,'$.summary') AS summary,bm.receipt_digest AS digest,t.settled_ms AS verifiedAt FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN executive_member_terminals t USING(barrier_id,child_thread_id,child_run_id) WHERE b.mission_id=? AND b.generation=? AND bm.terminal_state='succeeded' AND bm.receipt_digest IS NOT NULL AND json_type(bm.result_json,'$.summary')='text' ORDER BY t.settled_ms DESC,bm.rowid DESC LIMIT 1",
		id,
		generation,
	);
	const lastVerifiedDeliverable =
		reviewed && (!terminal || reviewed.verifiedAt >= terminal.verifiedAt)
			? reviewed
			: (terminal ?? null);
	const source = context && "source" in context ? context : undefined;
	const profile =
		source &&
		tx.get<{ audience: string }>(
			"SELECT json_extract(profile,'$.audience') AS audience FROM signal_profiles WHERE source=?",
			source.source,
		);
	const subject = brief.slice(0, 180);
	const options = [
		verified
			? `Retry the failed verification for “${subject}”`
			: `Restart “${subject}” from ${lastVerifiedDeliverable?.summary.slice(0, 100) ?? "the original brief"}`,
		`Resume “${subject}” with its current assignments`,
		`Cancel “${subject}”`,
	];
	const body = canonicalJson({
		missionId: id,
		generation,
		brief,
		lastVerifiedDeliverable,
		...(context && "at" in context ? { observations: context } : {}),
		...(source ? { verification: source } : {}),
		evidence,
		reason,
		summary: `“${subject}” ${verified ? "failed independent verification" : "has reported no progress for twelve active hours"}. Automatic spend is on hold.`,
		options,
		recommendation: options[0],
	});
	tx.run(
		"INSERT OR IGNORE INTO executive_mission_holds(mission_id,generation,cause,evidence,created_ms) VALUES(?,?,?,?,?)",
		id,
		generation,
		reason,
		evidence,
		now,
	);
	tx.run(
		"INSERT OR IGNORE INTO executive_escalations(id,mission,generation,reason,body,audience,created_ms) VALUES(?,?,?,?,?,?,?)",
		key,
		id,
		generation,
		reason,
		body,
		profile ? narrowAudience(mission.audience, JSON.parse(profile.audience)) : mission.audience,
		now,
	);
	return { id: key };
}
export function publishEscalations(tx: SqliteSyncTx, scope: string, now: number) {
	for (const row of tx.all<{
		id: string;
		mission: string;
		generation: number;
		body: string;
		audience: string;
		mission_thread_id: string;
	}>(
		"SELECT e.*,m.mission_thread_id FROM executive_escalations e JOIN missions m ON m.id=e.mission AND m.generation=e.generation WHERE m.current=1 AND m.state IN ('reserved','waiting','running') AND e.published=0 ORDER BY e.created_ms,e.id LIMIT 32",
	)) {
		const body = JSON.parse(row.body);
		openOrFoldDecisionSync(tx, {
			scope,
			id: row.id,
			askerId: row.mission_thread_id,
			foldKey: row.id,
			authority: "owner",
			question: body.summary,
			options: body.options,
			recommendation: body.recommendation,
			nowMs: now,
		});
		tx.run(
			"INSERT OR IGNORE INTO executive_room_notices VALUES(?,'escalation',?,?,?)",
			row.id,
			row.body,
			row.audience,
			now,
		);
		tx.run("UPDATE executive_escalations SET published=1 WHERE id=?", row.id);
	}
	tx.run(
		"UPDATE executive_escalations AS e SET (thread,seat_generation)=(SELECT p.thread_id,p.generation FROM executive_principals p WHERE p.scope=? AND p.active=1 AND p.role=? ORDER BY p.generation DESC,p.thread_id LIMIT 1) WHERE e.published=1 AND NOT EXISTS(SELECT 1 FROM executive_offer_deliveries d WHERE d.batch=e.id) AND NOT EXISTS(SELECT 1 FROM executive_principals old WHERE old.active=1 AND old.thread_id=e.thread AND old.generation=e.seat_generation) AND EXISTS(SELECT 1 FROM missions m WHERE m.id=e.mission AND m.current=1 AND m.generation=e.generation AND m.state IN ('running','waiting','reserved'))",
		scope,
		scope.startsWith("acct_") ? "chief" : "manager",
	);
}
export function applyEscalationAnswer(tx: SqliteSyncTx, request: ApplyRequest, now: number) {
	const row = tx.get<{ mission: string; generation: number; body: string }>(
		"SELECT mission,generation,body FROM executive_escalations WHERE id=?",
		String(request.args.decisionId),
	);
	if (!row) {
		answerAgentQuestion(
			tx,
			request.grant.projectId,
			{
				decisionId: String(request.args.decisionId),
				option: String(request.args.option),
				actor: request.grant.actorId,
			},
			now,
		);
		return;
	}
	const mission = tx.get<MissionRow>(
		"SELECT * FROM missions WHERE id=? AND generation=? AND current=1 AND state IN ('reserved','waiting','running')",
		row.mission,
		row.generation,
	);
	if (!mission) throw new RefusalSignal("stale_version");
	const packet = JSON.parse(row.body),
		choice = packet.options.indexOf(request.args.option);
	if (choice < 0 || !request.args.displayedDigest) throw new RefusalSignal("invalid_option");
	if (choice === 1) {
		tx.run(
			"UPDATE missions SET updated_ms=?,revision=revision+1 WHERE id=? AND generation=?",
			now,
			row.mission,
			row.generation,
		);
		tx.run(
			"UPDATE mission_worker_progress SET completed_ms=max(completed_ms,?) WHERE mission_id=? AND generation=?",
			now,
			row.mission,
			row.generation,
		);
		routeMissionIncident(
			tx,
			mission,
			`resume:${String(request.args.decisionId)}`,
			"owner_resumed",
			packet.evidence,
			now,
		);
		closeMissionEscalations(tx, row.mission, row.generation, now);
	} else {
		const op = choice === 2 ? "mission_cancel" : "mission_steer";
		applyMissionCommand(
			tx,
			{
				...request,
				op,
				grant: { ...request.grant, seat: "system", allowedOps: [op] },
				args: {
					missionId: row.mission,
					generation: row.generation,
					revision: mission.revision,
					...(choice === 0 ? { brief: packet.brief } : {}),
				},
			},
			now,
			choice === 0 ? { option: packet.options[0], evidence: packet.evidence } : undefined,
		);
	}
}
export function sweepActive(tx: SqliteSyncTx) {
	return (
		!tx.get("SELECT 1 FROM sqlite_schema WHERE name='project_meta'") ||
		!!tx.get("SELECT 1 FROM project_meta WHERE status='active'")
	);
}
export function activeElapsed(tx: SqliteSyncTx, start: number, now: number) {
	const pausedRow = tx.get<{ ms: number }>(
		"SELECT coalesce(sum(min(?,coalesce(end_ms,?))-max(?,start_ms)),0) AS ms FROM executive_suspensions WHERE start_ms<? AND coalesce(end_ms,?)>?",
		now,
		now,
		start,
		now,
		now,
		start,
	);
	if (!pausedRow) {
		throw new Error("Aggregate suspension elapsed query returned no row.");
	}
	return Math.max(0, now - start - pausedRow.ms);
}
export function beginMissionSweep(tx: SqliteSyncTx, now: number) {
	if (!sweepActive(tx)) return [];
	const interval = 5 * 60000;
	if (
		!tx.run(
			"UPDATE executive_sweep_clock SET next_ms=? WHERE id=1 AND (next_ms<=? OR next_ms>?)",
			now + interval,
			now,
			now + interval,
		).changes
	)
		return [];
	const work = tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_items'")
		? "EXISTS(SELECT 1 FROM work_items w WHERE w.run_id=bm.child_run_id AND w.status NOT IN ('closed','accepted','cancelled')) AS workOpen,EXISTS(SELECT 1 FROM work_evidence e JOIN work_items w ON w.id=e.work_item_id AND w.revision=e.work_revision WHERE w.run_id=bm.child_run_id AND e.verified=1) AS hasProof"
		: "0 AS workOpen,0 AS hasProof";
	const receipts = tx.get("SELECT 1 FROM sqlite_schema WHERE name='account_meta'")
		? "account_receipts"
		: "receipts";
	return tx.all<{
		thread: string;
		host: string;
		epoch: number;
		run: string;
		generation: number;
		mission: string;
		revision: number;
		terminal: string | null;
		workOpen: number;
		hasProof: number;
		settled: number;
		question: number;
		updated: number;
		lastProgress: number;
	}>(
		`SELECT ${work}, coalesce(t.settled_ms,m.updated_ms) AS settled,
			bm.child_thread_id AS thread,p.host_id AS host,p.epoch,bm.child_run_id AS run,
			b.generation,m.id AS mission,m.revision,bm.terminal_state AS terminal,
			EXISTS(SELECT 1 FROM mission_questions q WHERE q.mission_id=m.id AND q.generation=m.generation
				AND q.child_thread_id=bm.child_thread_id AND q.child_run_id=bm.child_run_id AND q.answered=0) AS question,
			m.updated_ms AS updated,coalesce(progress.completed_ms,rc.created_at,0) AS lastProgress
		FROM barrier_members bm
		LEFT JOIN ${receipts} rc ON rc.idempotency_key='req:'||bm.reservation_key
		JOIN barriers b ON b.id=bm.barrier_id
		JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation
		JOIN mission_placements p ON p.thread_id=bm.child_thread_id
		LEFT JOIN mission_worker_progress progress ON progress.mission_id=m.id AND progress.generation=b.generation
			AND progress.thread_id=bm.child_thread_id AND progress.run_id=bm.child_run_id
		LEFT JOIN executive_member_terminals t USING(barrier_id,child_thread_id,child_run_id)
		WHERE m.current=1 AND m.state IN ('reserved','waiting','running')
		UNION ALL
		SELECT 0,0,m.updated_ms,m.mission_thread_id,p.host_id,p.epoch,m.id,m.generation,m.id,m.revision,NULL,0,
			m.updated_ms,coalesce(progress.completed_ms,m.created_ms)
		FROM missions m JOIN mission_placements p ON p.thread_id=m.mission_thread_id
		LEFT JOIN mission_worker_progress progress ON progress.mission_id=m.id AND progress.generation=m.generation
			AND progress.thread_id=m.mission_thread_id AND progress.run_id=m.id
		WHERE m.current=1 AND (m.state IN ('running','waiting') OR (m.state='reserved' AND EXISTS(
			SELECT 1 FROM mission_outbox o WHERE o.mission_id=m.id AND o.generation=m.generation AND o.kind='dispatch' AND o.state='acked')))
			AND m.updated_ms<=?`,
		now - 12 * 3600000,
	);
}
export function routeMemberObservation(
	tx: SqliteSyncTx,
	thread: string,
	run: string,
	host: string | undefined,
	epoch: number | undefined,
	missionId: string | undefined,
	generation: number | undefined,
	key: string,
	reason: string,
	revision: number,
	detail: string,
	now: number,
) {
	const m = tx.get<MissionRow & { host_id: string; epoch: number }>(
		"SELECT m.*,p.host_id,p.epoch FROM missions m JOIN barriers b ON b.mission_id=m.id AND b.generation=m.generation JOIN barrier_members bm ON bm.barrier_id=b.id JOIN mission_placements p ON p.thread_id=bm.child_thread_id WHERE bm.child_thread_id=? AND bm.child_run_id=? ORDER BY m.generation DESC LIMIT 1",
		thread,
		run,
	);
	if (!m) return false;
	if (
		(!missionId || (m.id === missionId && m.generation === generation)) &&
		(host === undefined || (m.host_id === host && m.epoch === epoch))
	)
		routeMissionIncident(
			tx,
			m,
			sha256Hex(canonicalJson([m.id, m.generation, key, revision])),
			reason,
			detail,
			now,
		);
	return true;
}
