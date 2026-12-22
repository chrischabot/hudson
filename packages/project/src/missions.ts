import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import {
	MISSION_SETTLEMENT_MAX_BYTES,
	type MissionBriefingPacket,
	MissionCommand,
	WorkerContract,
} from "@hudson/protocol/executive";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { artifactPart, receiveArtifact } from "./artifact-parts.ts";
import * as grants from "./executive-grants.ts";
import type { ApplyRequest } from "./home.ts";
import { abandonLaunch, holdLaunch, retryHeldLaunches } from "./mission-holds.ts";
import { missionMemberOutcomes } from "./mission-outcomes.ts";
import { pathsFor } from "./mission-paths.ts";
import { assignStage, planTeam } from "./mission-plan.ts";
import { endSleep, routeQuestion } from "./mission-questions.ts";
import { askBeforeRelease } from "./mission-release.ts";
import { recordReview, requireTeamFinished, reviewOf } from "./mission-reviews.ts";
import { RefusalSignal } from "./refusals.ts";
import { changeBase, requireChangeResults } from "./reviews.ts";
import { closeHeldStart, holdStart, mintStandingDelivery } from "./work-asks.ts";
import { autoRetireReviewerOnVerdict } from "./work-reviews.ts";

export interface MissionRow {
	id: string;
	generation: number;
	current: number;
	state: string;
	revision: number;
	ops_thread_id: string;
	mission_thread_id: string;
	audience: string;
	brief_json: string;
	principal_binding: string;
	request_digest: string;
	cause_key: string;
	created_ms: number;
}
interface BarrierRow {
	id: string;
	mode: string;
	state: string;
	parent_task_id: number;
	parent_thread_id: string;
	required_count: number;
	deadline_ms: number;
}
interface MemberRow {
	wait_id: string;
	deadline_ms: number;
	result_json: string | null;
	barrier_id: string;
	child_thread_id: string;
	child_run_id: string;
	expected_epoch: number;
	parent_thread_id: string;
	contract_json: string;
	contract_digest: string;
	remaining_depth: number;
	terminal_state: string | null;
	receipt_digest: string | null;
}
const fail = (
	kind: "invalid_args" | "invalid_grant" | "idempotency_conflict",
	detail: string,
): never => {
	throw new RefusalSignal(kind, { detail });
};
const invalid = (detail: string): never => fail("invalid_args", detail);
const denied = (): never =>
	fail("invalid_grant", "No current mission assignment permits this operation.");
const conflict = (detail: string): never => fail("idempotency_conflict", detail);
const digest = (value: unknown) => hexEncode(sha256(canonicalBytes(value)));
export function requireActorPlacement(
	tx: SqliteReadSyncTx,
	grant: ApplyRequest["grant"],
	op: string,
) {
	if (grant.seat === "system") return;
	if (["ops", "mission", "manager", "chief"].includes(grant.seat))
		grants.admitPrincipal(tx, grant, op);
	const fence = grant.actorPlacement;
	if (!fence) return denied();
	const placed = tx.get<{ host_id: string; epoch: number }>(
		"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
		grant.threadId,
	);
	if (
		placed
			? placed.host_id !== fence.hostId || placed.epoch !== fence.epoch
			: op !== "mission_dispatch" || grant.seat !== "ops" || fence.epoch !== 1
	)
		denied();
}
export function closeMissionEscalations(tx: SqliteSyncTx, m: string, gen: number, now: number) {
	tx.run(
		"UPDATE decisions SET state='withdrawn',updated_at=?,version=version+1 WHERE state='open' AND id IN(SELECT id FROM executive_escalations WHERE mission=? AND generation=?)",
		now,
		m,
		gen,
	);
	tx.run("UPDATE executive_escalations SET published=2 WHERE mission=? AND generation=?", m, gen);
	tx.run("DELETE FROM executive_mission_holds WHERE mission_id=? AND generation=?", m, gen);
}

export function applyMissionCommand(
	tx: SqliteSyncTx,
	request: ApplyRequest,
	now: number,
	recovery?: { option: string; evidence: string },
	message?: string,
) {
	const { grant, requestId } = request;
	if (!grant.allowedOps.includes(request.op)) denied();
	const limit = request.op === "mission_artifact_publish" ? 98_304 : 32_768;
	if (canonicalBytes(request.args).byteLength > limit)
		invalid(`Mission packet exceeds ${limit / 1024} KiB.`);
	const decoded = Schema.decodeUnknownOption(MissionCommand)(
		{ ...request.args, op: request.op },
		{ onExcessProperty: "error" },
	);
	if (decoded._tag === "None") return invalid("Invalid mission command.");
	const cmd = decoded.value;
	grants.assertGrantAllowsOperation(tx, {
		scope: grant.projectId,
		threadId: grant.threadId,
		op: cmd.op,
		nowMs: now,
	});
	const generation = cmd.op === "mission_dispatch" ? 1 : cmd.generation;
	const getMission = () =>
		tx.get<MissionRow>(
			"SELECT * FROM missions WHERE id=? AND generation=?",
			cmd.missionId,
			generation,
		);
	const enqueue = (
		kind: string,
		key: string,
		target: string,
		payload: unknown,
		gen = generation,
	) => {
		const eventKey = canonicalJson([cmd.missionId, gen, kind, key]);
		const hash = digest(payload);
		const inserted = tx.run(
			"INSERT INTO mission_outbox(event_key,mission_id,generation,kind,target_thread_id,payload_json,digest,state,due_ms) VALUES(?,?,?,?,?,?,?,'ready',?) ON CONFLICT(event_key) DO NOTHING",
			eventKey,
			cmd.missionId,
			gen,
			kind,
			target,
			canonicalJson(payload),
			hash,
			now,
		);
		if (
			!inserted.changes &&
			tx.get<{ digest: string }>("SELECT digest FROM mission_outbox WHERE event_key=?", eventKey)
				?.digest !== hash
		)
			conflict("Conflicting mission delivery.");
		return eventKey;
	};
	const bindPlacement = (thread: string, host: string, epoch: number) => {
		tx.run(
			"INSERT INTO mission_placements(thread_id,host_id,epoch) VALUES(?,?,?) ON CONFLICT(thread_id) DO NOTHING",
			thread,
			host,
			epoch,
		);
		const placement = tx.get<{ host_id: string; epoch: number }>(
			"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
			thread,
		);
		if (!placement || placement.host_id !== host || placement.epoch !== epoch)
			conflict("Mission reservation conflicts with registered placement.");
	};
	const reply = (
		result: Record<string, unknown>,
		audience: readonly string[] = [grant.actorId],
		packet?: typeof MissionBriefingPacket.Type,
	) => ({
		outcomeKind: "ok" as const,
		noOp: result.disposition === "duplicate" || result.disposition === "obsolete",
		result,
		changes: [{ op: cmd.op, missionId: cmd.missionId, generation, ...(packet ? { packet } : {}) }],
		audience,
	});
	if (cmd.op === "mission_dispatch") {
		const executive = grant.seat === "chief" || grant.seat === "manager";
		const {
			op: _op,
			missionId: _mid,
			missionThreadId: _tid,
			opsThreadId,
			causeKey,
			...terms
		} = cmd;
		const proof = grant.ownerObjective;
		const ops =
			executive && proof
				? tx.get<{ generation: number }>(
						"SELECT generation FROM executive_principals JOIN mission_placements USING(thread_id) WHERE scope=? AND thread_id=? AND role='ops' AND active=1",
						grant.projectId,
						opsThreadId,
					)
				: undefined;
		if (
			(executive
				? !ops
				: grant.seat !== "system" && (grant.seat !== "ops" || opsThreadId !== grant.threadId)) ||
			(proof &&
				(proof.operation !== request.op ||
					proof.target !== grant.projectId ||
					proof.payloadDigest !== digest({ scope: grant.projectId, terms }) ||
					causeKey !== digest(proof.submission) ||
					tx.get(
						"SELECT 1 FROM mem_source_tombstones WHERE source_home=? AND thread_id=? AND entry_id=?",
						grant.projectId,
						proof.submission.threadId,
						proof.submission.entryId,
					))) ||
			opsThreadId === cmd.missionThreadId ||
			!cmd.audience.every((a) => grant.audience.includes(a))
		)
			denied();
		const existing = getMission();
		if (existing) {
			if (existing.request_digest !== digest(cmd) || existing.principal_binding !== grant.actorId)
				conflict("Mission already reserved with another contract.");
			return reply({ missionId: cmd.missionId, generation, disposition: "duplicate" });
		}
		tx.run(
			"INSERT INTO missions(id,generation,current,ops_thread_id,mission_thread_id,cause_key,request_digest,principal_binding,brief_json,audience,state,created_ms,updated_ms) VALUES(?,1,1,?,?,?,?,?,?,?,'reserved',?,?)",
			cmd.missionId,
			cmd.opsThreadId,
			cmd.missionThreadId,
			cmd.causeKey,
			digest(cmd),
			grant.actorId,
			canonicalJson(cmd),
			canonicalJson(cmd.audience),
			now,
			now,
		);
		grants.provisionPrincipal(
			tx,
			grant.projectId,
			"mission",
			cmd.missionThreadId,
			cmd.audience,
			`mission:${cmd.missionId}`,
		);
		bindPlacement(cmd.missionThreadId, cmd.targetHostId, 1);
		tx.run(
			"INSERT OR IGNORE INTO executive_direct_runs(id,scope,thread,seat_id,generation,cause,deadline_ms,started_ms,brief,host,epoch,mission,mission_thread,state) VALUES(?,?,?,?,1,?,0,?,?,?,?,?,?,'mission')",
			cmd.missionId,
			grant.projectId,
			cmd.missionThreadId,
			`mission:${cmd.missionId}`,
			`mission:${cmd.missionId}`,
			now,
			cmd.brief,
			cmd.targetHostId,
			1,
			cmd.missionId,
			cmd.missionThreadId,
		);
		if (
			!executive &&
			(grant.actorPlacement ||
				!tx.get("SELECT 1 FROM mission_placements WHERE thread_id=?", cmd.opsThreadId))
		)
			bindPlacement(
				cmd.opsThreadId,
				grant.actorPlacement?.hostId ?? grant.hostId,
				grant.actorPlacement?.epoch ?? 1,
			);
		if (ops && proof)
			enqueue("handoff", causeKey, opsThreadId, {
				message: `This mission is already dispatched to its own thread. Act only on its reports and do not dispatch it again.\n\nBrief: ${cmd.brief}`,
				seatGeneration: ops.generation,
				requester: grant.threadId,
				requesterGeneration: grant.generation,
				request: proof.submission,
			});
		else
			enqueue("dispatch", cmd.causeKey, cmd.missionThreadId, message ? { ...cmd, message } : cmd);
		if (cmd.team)
			planTeam(
				tx,
				grant.projectId,
				{ id: cmd.missionId, thread: cmd.missionThreadId },
				cmd.team,
				now,
			);
		return reply({
			missionId: cmd.missionId,
			generation,
			revision: 1,
			disposition: "accepted",
			...holdStart(tx, grant.projectId, cmd, now),
		});
	}
	const mission = getMission() ?? denied();
	const missionSeat = grant.threadId === mission.mission_thread_id && grant.seat === "mission";
	const opsSeat = grant.threadId === mission.ops_thread_id && grant.seat === "ops";
	const assignment = (thread: string, run?: string) =>
		tx.get<MemberRow>(
			`SELECT m.* FROM barrier_members m JOIN barriers b ON b.id=m.barrier_id WHERE b.mission_id=? AND b.generation=? AND m.child_thread_id=? AND (? IS NULL OR m.child_run_id=?) ORDER BY (m.terminal_state IS NULL) DESC,m.rowid DESC LIMIT 1`,
			cmd.missionId,
			generation,
			thread,
			run ?? null,
			run ?? null,
		);
	const callerMember = assignment(grant.threadId);
	if ("actorRunId" in cmd && cmd.actorRunId && callerMember?.child_run_id !== cmd.actorRunId)
		denied();
	if (!missionSeat && !opsSeat && !callerMember && grant.seat !== "system") denied();
	const obsolete = () => reply({ disposition: "obsolete", generation, requestId });
	if (!mission.current || ["cancelled", "settled", "superseded"].includes(mission.state))
		return obsolete();
	const audience = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
		JSON.parse(mission.audience),
	);
	const mArgs = [cmd.missionId, generation] as const;
	const touch = (state: string) =>
		tx.run(
			"UPDATE missions SET state=?,revision=revision+1,updated_ms=? WHERE id=? AND generation=?",
			state,
			now,
			...mArgs,
		);
	const members = (barrierId: string) =>
		tx.all<MemberRow>(
			"SELECT * FROM barrier_members WHERE barrier_id=? ORDER BY child_thread_id,child_run_id",
			barrierId,
		);
	const barrier = (id: string) =>
		tx.get<BarrierRow>(
			"SELECT * FROM barriers WHERE id=? AND mission_id=? AND generation=?",
			id,
			...mArgs,
		);
	const receipt = (state: string, rev = mission.revision + 1) =>
		reply({ disposition: state, missionId: cmd.missionId, generation, revision: rev, requestId });
	const openMembers = () =>
		tx.all<MemberRow>(
			"SELECT m.* FROM barrier_members m JOIN barriers b ON b.id=m.barrier_id WHERE b.mission_id=? AND b.generation=? AND m.terminal_state IS NULL",
			...mArgs,
		);
	const cancelBarriers = () =>
		tx.run(
			"UPDATE barriers SET state='cancelled',revision=revision+1 WHERE mission_id=? AND generation=? AND state IN ('waiting','building')",
			...mArgs,
		);
	const waitingMembers = (id: string) =>
		tx.all<MemberRow>(
			"SELECT * FROM barrier_members WHERE wait_id=? ORDER BY child_thread_id,child_run_id",
			id,
		);
	const finishMember = (m: MemberRow, outcome: string, hash: string, summary: string) => {
		const artifacts = tx.all<{ digest: string; name: string }>(
			"SELECT digest,name FROM mission_artifacts WHERE mission=? AND generation=? AND run=? ORDER BY digest",
			...mArgs,
			m.child_run_id,
		);
		const review = reviewOf(tx, ...mArgs, m.child_run_id);
		const bArgs = [m.barrier_id, m.child_thread_id, m.child_run_id] as const;
		tx.run(
			"UPDATE barrier_members SET terminal_state=?,receipt_digest=?,result_json=? WHERE barrier_id=? AND child_thread_id=? AND child_run_id=? AND terminal_state IS NULL",
			outcome,
			hash,
			canonicalJson({ summary, audience, artifact_refs: artifacts, ...(review ? { review } : {}) }),
			...bArgs,
		);
		abandonLaunch(tx, m.child_thread_id);
		grants.revokeMissionGrants(tx, grant.projectId, mission.id, now, m.child_thread_id);
		tx.run("INSERT OR IGNORE INTO executive_member_terminals VALUES(?,?,?,?)", ...bArgs, now);
	};
	const describeMember = (m: MemberRow) => ({
		childRunId: m.child_run_id,
		childThreadId: m.child_thread_id,
		outcome: m.terminal_state,
		...(m.result_json ? JSON.parse(m.result_json) : {}),
	});
	const collect = (id: string) =>
		tx.run(
			"UPDATE barrier_members SET collected=1 WHERE wait_id=? AND terminal_state IS NOT NULL",
			id,
		);
	const reconcile = (b: BarrierRow) => {
		const rows = waitingMembers(b.id);
		if (
			b.state !== "waiting" ||
			b.mode === "sleep" ||
			rows.filter((m) => m.terminal_state !== null).length < b.required_count
		)
			return false;
		tx.run(
			"UPDATE barriers SET state='satisfied',revision=revision+1 WHERE id=? AND state='waiting'",
			b.id,
		);
		enqueue("wake", b.id, b.parent_thread_id, {
			barrierId: b.id,
			parentTaskId: b.parent_task_id,
			outcomes: rows.map(describeMember),
		});
		collect(b.id);
		return true;
	};
	if (cmd.op === "mission_steer" || cmd.op === "mission_cancel") {
		if (!opsSeat && grant.seat !== "system") denied();
		if (mission.revision !== cmd.revision) return conflict("Mission revision changed.");
		closeMissionEscalations(tx, ...mArgs, now);
		if (cmd.op === "mission_cancel") closeHeldStart(tx, mission.id);
		grants.revokeMissionGrants(tx, grant.projectId, mission.id, now);
		tx.run(
			"UPDATE missions SET current=0,state='superseded',revision=revision+1,updated_ms=? WHERE id=? AND generation=?",
			now,
			cmd.missionId,
			generation,
		);
		const brief = JSON.parse(mission.brief_json) as Record<string, unknown>;
		if (cmd.op === "mission_steer") brief.brief = cmd.brief;
		const next = generation + 1;
		const isCancel = cmd.op === "mission_cancel";
		tx.run(
			"UPDATE executive_principals SET generation=?,active=? WHERE scope=? AND seat_id=? AND generation=?",
			next,
			isCancel ? 0 : 1,
			grant.projectId,
			`mission:${mission.id}`,
			generation,
		);
		const state = isCancel ? "cancelled" : "reserved";
		tx.run(
			"INSERT INTO missions(id,generation,current,ops_thread_id,mission_thread_id,cause_key,request_digest,principal_binding,brief_json,audience,state,created_ms,updated_ms) VALUES(?,?,1,?,?,?,?,?,?,?,?,?,?)",
			mission.id,
			next,
			mission.ops_thread_id,
			mission.mission_thread_id,
			mission.cause_key,
			digest(cmd),
			mission.principal_binding,
			canonicalJson(brief),
			mission.audience,
			state,
			now,
			now,
		);
		for (const prior of tx.all<{ target_thread_id: string; payload_json: string }>(
			"SELECT target_thread_id,payload_json FROM mission_outbox WHERE mission_id=? AND generation=? AND kind='abort' AND state IN ('ready','leased')",
			mission.id,
			generation,
		)) {
			const abort = JSON.parse(prior.payload_json);
			if (abort.childRunId)
				enqueue(
					"abort",
					abort.childRunId,
					prior.target_thread_id,
					{
						childRunId: abort.childRunId,
						obsoleteGeneration: abort.obsoleteGeneration ?? generation,
					},
					next,
				);
		}
		tx.run(
			"UPDATE mission_outbox SET state='obsolete' WHERE mission_id=? AND generation=? AND state IN ('ready','leased')",
			mission.id,
			generation,
		);
		cancelBarriers();
		for (const child of openMembers()) {
			enqueue(
				"abort",
				child.child_run_id,
				child.child_thread_id,
				{ childRunId: child.child_run_id, obsoleteGeneration: generation },
				next,
			);
		}
		enqueue(
			isCancel ? "abort" : "dispatch",
			requestId,
			mission.mission_thread_id,
			{
				...brief,
				generation: next,
				obsoleteGeneration: generation,
				...(recovery ? { message: canonicalJson({ brief: brief.brief, recovery }) } : {}),
			},
			next,
		);
		return reply({ generation: next, revision: 1, state });
	}
	const working = (run: string | undefined) =>
		callerMember?.terminal_state === null && run === callerMember.child_run_id
			? callerMember
			: denied();
	if (cmd.op === "mission_artifact_publish") {
		const owner = { mission: mission.id, generation, run: working(cmd.actorRunId).child_run_id };
		return reply(receiveArtifact(tx, owner, cmd, invalid));
	}
	const contractOf = (member: MemberRow) =>
		Schema.decodeUnknownSync(WorkerContract)(JSON.parse(member.contract_json));
	if (cmd.op === "mission_review") {
		const m = working(cmd.actorRunId);
		recordReview(tx, mission, { contract: contractOf(m), runId: m.child_run_id }, cmd.review, now);
		autoRetireReviewerOnVerdict(
			tx,
			m.child_thread_id,
			mission.mission_thread_id,
			mission.id,
			generation,
			now,
		);
		return receipt("accepted", mission.revision);
	}
	if (cmd.op === "mission_artifact_read") {
		const base = changeBase(tx, mission.id, cmd.digest);
		const inputs = callerMember && contractOf(callerMember).inputs;
		if (
			!missionSeat &&
			(!callerMember ||
				callerMember.terminal_state !== null ||
				cmd.actorRunId !== callerMember.child_run_id ||
				(inputs
					? !inputs.includes(cmd.digest)
					: !base && contractOf(callerMember).role !== "reviewer"))
		)
			denied();
		const artifact =
			base ??
			tx.get<{ name: string; bytes: string }>(
				"SELECT a.name,a.bytes FROM mission_artifacts a JOIN barrier_members bm ON bm.child_run_id=a.run JOIN barriers b ON b.id=bm.barrier_id AND b.mission_id=a.mission AND b.generation=a.generation WHERE a.mission=? AND a.generation=? AND a.digest=? AND bm.result_json IS NOT NULL LIMIT 1",
				mission.id,
				generation,
				cmd.digest,
			);
		if (!artifact) return denied();
		return reply({ digest: cmd.digest, ...artifactPart(artifact, cmd.part ?? 0) });
	}
	if (cmd.op === "mission_prepare_settlement" || cmd.op === "mission_settle") {
		if (!missionSeat) denied();
		if (
			cmd.packet.artifact_refs.some(
				(ref) =>
					!tx.get(
						"SELECT 1 FROM mission_artifacts WHERE mission=? AND generation=? AND digest=?",
						mission.id,
						generation,
						ref,
					),
			)
		)
			invalid("Artifact is outside the Mission.");
	}
	if (cmd.op === "mission_prepare_settlement") {
		if (
			cmd.packet.strategic_fact_candidates.some((c) =>
				audience.some((a) => !c.audience.includes(a)),
			)
		)
			denied();
		requireChangeResults(tx, mission.id, cmd.packet.changes);
		requireTeamFinished(tx, mission.id, generation, cmd.packet);
		endSleep(tx, mission);
		tx.run(
			"UPDATE missions SET settlement_draft=? WHERE id=? AND generation=?",
			canonicalJson(cmd.packet),
			mission.id,
			generation,
		);
		return receipt("accepted", mission.revision);
	}
	if (cmd.op === "mission_settle") {
		if (
			cmd.revision !== mission.revision ||
			cmd.packet.generation !== generation ||
			cmd.packet.missionId !== mission.id
		)
			conflict("Settlement revision or mission mismatch.");
		if (
			!cmd.packet.audience.every((a) => audience.includes(a)) ||
			!cmd.packet.strategic_fact_candidates.every((c) =>
				cmd.packet.audience.every((a) => c.audience.includes(a)),
			)
		)
			denied();
		requireTeamFinished(tx, mission.id, generation, cmd.packet);
		if (cmd.packet.outcome === "failed" || cmd.packet.outcome === "cancelled") {
			for (const child of openMembers()) {
				enqueue("abort", child.child_run_id, child.child_thread_id, {
					childRunId: child.child_run_id,
					barrierId: child.barrier_id,
				});
				finishMember(
					child,
					"cancelled",
					digest([requestId, child.child_run_id, "cancelled"]),
					"Mission ended before this assignment completed.",
				);
			}
			cancelBarriers();
		}
		tx.run(
			"UPDATE barriers SET state='satisfied',revision=revision+1 WHERE mission_id=? AND generation=? AND state IN ('waiting','building') AND mode!='sleep' AND NOT EXISTS(SELECT 1 FROM barrier_members m WHERE m.barrier_id=barriers.id AND m.terminal_state IS NULL)",
			...mArgs,
		);
		if (
			tx.get(
				"SELECT 1 FROM barriers WHERE mission_id=? AND generation=? AND state IN ('waiting','building')",
				...mArgs,
			) ||
			openMembers().length
		)
			conflict("Open assignments require disposition before settlement.");
		const packet = { ...cmd.packet, member_outcomes: missionMemberOutcomes(tx, ...mArgs) };
		if (canonicalBytes(packet).length > MISSION_SETTLEMENT_MAX_BYTES)
			packet.member_outcomes = packet.member_outcomes.map((member) => ({
				...member,
				run: `sha256:${digest(member.run)}`,
			}));
		if (canonicalBytes(packet).length > MISSION_SETTLEMENT_MAX_BYTES)
			invalid("Settlement exceeds the delivery budget.");
		const terminalKey = enqueue("settlement", "terminal", mission.ops_thread_id, {
			missionId: mission.id,
			generation,
			disposition: "settled",
		});
		tx.run(
			"INSERT OR IGNORE INTO mission_settlements VALUES(?,?,?)",
			terminalKey,
			canonicalJson(packet),
			digest(packet),
		);
		if (packet.audience.includes("owner") || packet.audience.includes("*"))
			tx.run(
				"INSERT OR IGNORE INTO executive_pending_briefings(event_key) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM executive_briefings WHERE event_key=?)",
				terminalKey,
				terminalKey,
			);
		const seatRole = grant.projectId.startsWith("acct_") ? "chief" : "manager";
		const executive =
			tx.get<{ thread_id: string; generation: number }>(
				"SELECT e.thread_id,e.generation FROM executive_principals e JOIN mission_outbox h ON h.mission_id=? AND h.kind='handoff' AND json_extract(h.payload_json,'$.requester')=e.thread_id AND json_extract(h.payload_json,'$.requesterGeneration')=e.generation WHERE e.scope=? AND e.active=1 AND e.role=? AND EXISTS(SELECT 1 FROM json_each(e.audience) r,json_each(?) a WHERE r.value<>'owner' AND a.value IN ('*',r.value)) AND e.thread_id=? LIMIT 1",
				mission.id,
				grant.projectId,
				seatRole,
				canonicalJson(packet.audience),
				mission.principal_binding,
			) ??
			(mission.principal_binding === mission.ops_thread_id &&
			tx.get(
				"SELECT 1 FROM executive_direct_runs WHERE scope=? AND mission=? AND state='mission'",
				grant.projectId,
				mission.id,
			)
				? tx.get<{ thread_id: string; generation: number }>(
						"SELECT e.thread_id,e.generation FROM executive_principals e WHERE e.scope=? AND e.active=1 AND e.role=? AND e.activated_ms<=? AND EXISTS(SELECT 1 FROM json_each(e.audience) r,json_each(?) a WHERE r.value<>'owner' AND a.value IN ('*',r.value)) LIMIT 1",
						grant.projectId,
						seatRole,
						mission.created_ms,
						canonicalJson(packet.audience),
					)
				: undefined);
		if (executive)
			enqueue("briefing", "terminal", executive.thread_id, {
				packet,
				seatGeneration: executive.generation,
			});
		closeMissionEscalations(tx, mission.id, generation, now);
		touch("settled");
		askBeforeRelease(
			tx,
			grant.projectId,
			mission,
			packet,
			String((JSON.parse(mission.brief_json) as { brief?: unknown }).brief ?? ""),
			now,
		);
		return reply(
			{ disposition: "accepted", revision: mission.revision + 1 },
			packet.audience,
			packet,
		);
	}
	let b = barrier(cmd.barrierId);
	if (cmd.op === "spawn_agent" || cmd.op === "await") {
		if (
			!missionSeat &&
			(!callerMember ||
				((cmd.op === "spawn_agent" || cmd.mode !== "sleep") && callerMember.remaining_depth < 1) ||
				callerMember.terminal_state !== null)
		)
			denied();
		if ((!b || b.state === "building") && cmd.deadlineMs <= now)
			invalid("The barrier deadline has elapsed.");
		if (!b) {
			tx.run(
				"INSERT INTO barriers(id,mission_id,generation,parent_thread_id,parent_task_id,mode,deadline_ms,state) VALUES(?,?,?,?,?,'all',?,'building')",
				cmd.barrierId,
				mission.id,
				generation,
				grant.threadId,
				cmd.parentTaskId,
				cmd.deadlineMs,
			);
			b = barrier(cmd.barrierId);
		}
		if (
			!b ||
			b.parent_thread_id !== grant.threadId ||
			b.parent_task_id !== cmd.parentTaskId ||
			(cmd.op === "spawn_agent" && b.state !== "building")
		)
			return conflict("Barrier registration changed.");
		if (cmd.op === "spawn_agent") {
			const c = assignStage(
				tx,
				mission.id,
				cmd.contract,
				(ref) => changeBase(tx, mission.id, ref) !== undefined,
			);
			if (
				(c.role !== "staff" && c.remainingDepth !== 0) ||
				c.remainingDepth >= (missionSeat ? 2 : (callerMember?.remaining_depth ?? 0)) ||
				[mission.mission_thread_id, mission.ops_thread_id].includes(c.childThreadId)
			)
				denied();
			if (c.standingSeat) {
				const seat = c.standingSeat;
				if (
					!missionSeat ||
					c.role !== "staff" ||
					seat.threadId !== c.childThreadId ||
					seat.hostId !== c.targetHostId ||
					seat.epoch !== c.epoch ||
					!tx.get("SELECT 1 FROM sqlite_schema WHERE name='staff_seats'") ||
					!tx.get(
						"SELECT 1 FROM staff_seats WHERE id=? AND generation=? AND thread_id=? AND host_id=? AND state='active'",
						seat.id,
						seat.generation,
						seat.threadId,
						seat.hostId,
					)
				)
					denied();
				if (
					tx.get(
						"SELECT 1 FROM barrier_members m JOIN barriers b ON b.id=m.barrier_id JOIN missions s ON s.id=b.mission_id AND s.generation=b.generation WHERE s.current=1 AND m.terminal_state IS NULL AND m.child_thread_id=?",
						c.childThreadId,
					)
				)
					conflict("Standing specialist is busy.");
			}
			const prior = assignment(c.childThreadId);
			if (
				c.standingSeat &&
				tx.get(
					"SELECT 1 FROM barrier_members m JOIN barriers b ON m.barrier_id=b.id WHERE b.mission_id=? AND m.child_thread_id=? AND m.remaining_depth<?",
					mission.id,
					c.childThreadId,
					c.remainingDepth,
				)
			)
				denied();
			if (
				(prior && (!c.standingSeat || prior.barrier_id === b.id || !prior.terminal_state)) ||
				members(b.id).length >= 64
			)
				conflict("Child is already assigned or the barrier is full.");
			const paths = pathsFor(c.write_paths);
			if (callerMember && !missionSeat) {
				const parent = JSON.parse(callerMember.contract_json) as {
					read_domains?: readonly string[];
					write_paths: readonly string[];
				};
				if (c.read_domains?.some((d) => !parent.read_domains?.includes(d))) denied();
				if (
					paths.some(
						(path) =>
							!parent.write_paths.some(
								(root) => root === "" || path === root || path.startsWith(`${root}/`),
							),
					)
				)
					denied();
			}
			const active = tx.all<{ contract_json: string }>(
				"SELECT m.contract_json FROM barrier_members m JOIN barriers b ON b.id=m.barrier_id JOIN missions s ON b.mission_id=s.id AND b.generation=s.generation WHERE s.current=1 AND m.terminal_state IS NULL AND m.target_host_id=? AND (? IS NULL OR m.child_run_id<>?)",
				c.targetHostId,
				callerMember?.child_run_id ?? null,
				callerMember?.child_run_id ?? null,
			);
			for (const other of active) {
				const prior = JSON.parse(other.contract_json) as { write_paths: readonly string[] };
				if (
					paths.some((p) =>
						prior.write_paths.some(
							(q) => !p || !q || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`),
						),
					)
				)
					conflict("An active assignment owns an overlapping write path.");
			}
			const contract = { ...c, write_paths: paths };
			if (!c.standingSeat && c.epoch !== 1)
				invalid("A new child reservation starts at placement epoch 1.");
			grants.enforceDelegatedSpawnGrant(tx, {
				scope: grant.projectId,
				missionId: mission.id,
				childThreadId: c.childThreadId,
				parentThreadId: callerMember?.child_thread_id,
				role: c.role,
				writePaths: c.role === "reviewer" || c.stage === "review" ? [] : paths,
				nowMs: now,
				stage: c.stage,
				baseBranch: (JSON.parse(mission.brief_json) as { baseBranch?: string }).baseBranch,
			});
			bindPlacement(c.childThreadId, c.targetHostId, c.epoch);
			tx.run(
				"INSERT INTO barrier_members(barrier_id,child_thread_id,child_run_id,expected_epoch,parent_thread_id,target_host_id,remaining_depth,contract_json,reservation_key,contract_digest,wait_id,deadline_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
				b.id,
				c.childThreadId,
				c.childRunId,
				c.epoch,
				grant.threadId,
				c.targetHostId,
				c.remainingDepth,
				canonicalJson(contract),
				requestId,
				digest(contract),
				b.id,
				cmd.deadlineMs,
			);
			enqueue("launch", requestId, c.childThreadId, {
				...cmd,
				contract,
				parentThreadId: grant.threadId,
			});
			if (contract.waiting)
				holdLaunch(
					tx,
					{ missionId: mission.id, generation, threadId: c.childThreadId },
					contract.waiting,
					now,
				);
			touch("running");
			return reply({
				disposition: "accepted",
				missionId: cmd.missionId,
				generation,
				revision: mission.revision + 1,
				requestId,
				...(contract.slot ? { slot: contract.slot } : {}),
				...(contract.waiting ? { waiting: contract.waiting } : {}),
			});
		}
		if (b.state !== "building" && b.state !== "waiting") {
			const wake = tx.get<{ payload_json: string }>(
				"SELECT payload_json FROM mission_outbox WHERE event_key=?",
				canonicalJson([mission.id, generation, "wake", b.id]),
			);
			const recorded = wake ? JSON.parse(wake.payload_json).outcomes : undefined;
			return reply({
				disposition: b.state,
				generation,
				revision: mission.revision,
				deadlineMs: b.deadline_ms,
				outcomes: recorded ?? waitingMembers(b.id).map(describeMember),
			});
		}
		if (b.state === "building" && cmd.mode !== "sleep") {
			tx.run(
				`UPDATE barrier_members SET wait_id=? WHERE collected=0 AND wait_id IN (SELECT id FROM barriers WHERE mission_id=? AND generation=? AND parent_thread_id=? AND state='satisfied' AND mode IN ('any','n')) AND (? OR child_thread_id IN (SELECT value FROM json_each(?)))`,
				b.id,
				mission.id,
				generation,
				grant.threadId,
				Number(cmd.adoptOutstanding === true),
				canonicalJson(cmd.members),
			);
		}
		const rows = waitingMembers(b.id);
		const set = new Set<string>(cmd.members);
		if (
			set.size !== cmd.members.length ||
			rows.length > 64 ||
			(cmd.adoptOutstanding
				? cmd.members.some((id) => !rows.some((m) => m.child_thread_id === id))
				: set.size !== rows.length || rows.some((m) => !set.has(m.child_thread_id)))
		)
			invalid("Wait must seal the exact reserved member set.");
		const count =
			cmd.mode === "sleep"
				? 0
				: cmd.mode === "wait_any"
					? 1
					: cmd.mode === "wait_n"
						? (cmd.n ?? 0)
						: rows.length;
		if (cmd.mode === "sleep" ? rows.length !== 0 : count < 1 || count > rows.length)
			invalid("Invalid wait threshold.");
		const mode = { sleep: "sleep", wait_any: "any", wait_all: "all", wait_n: "n" }[cmd.mode];
		const outcomes = rows.map(describeMember);
		if (b.state !== "building") {
			if (b.state === "waiting" && (b.mode !== mode || b.required_count !== count))
				return conflict("Sealed wait parameters changed.");
			return reply({
				disposition: b.state,
				generation,
				revision: mission.revision,
				deadlineMs: b.deadline_ms,
				outcomes,
			});
		}

		tx.run(
			"UPDATE barriers SET deadline_ms=?,mode=?,required_count=?,state='waiting',revision=revision+1 WHERE id=?",
			cmd.deadlineMs,
			mode,
			count,
			b.id,
		);
		if (
			mode === "sleep" &&
			tx.run(
				"UPDATE mission_questions SET consumed=1 WHERE mission_id=? AND generation=? AND child_thread_id=? AND task_id=? AND answered=1 AND consumed=0",
				mission.id,
				generation,
				grant.threadId,
				cmd.parentTaskId,
			).changes
		) {
			tx.run("UPDATE barriers SET state='satisfied',revision=revision+1 WHERE id=?", b.id);
			return reply({ disposition: "satisfied", generation, deadlineMs: cmd.deadlineMs });
		}
		const ready = reconcile({ ...b, state: "waiting", mode, required_count: count });
		touch(ready ? "running" : "waiting");
		return reply({
			disposition: ready ? "satisfied" : "waiting",
			deadlineMs: cmd.deadlineMs,
			outcomes,
			generation,
			revision: mission.revision + 1,
		});
	}
	if (!b) return denied();
	if (cmd.op === "mission_timeout") {
		if (grant.seat !== "system" && grant.threadId !== b.parent_thread_id) denied();
		const expired = cmd.childRunId
			? members(b.id).filter(
					(m) =>
						m.child_run_id === cmd.childRunId && m.terminal_state === null && m.deadline_ms <= now,
				)
			: waitingMembers(b.id).filter((m) => m.terminal_state === null);
		if (cmd.childRunId ? !expired.length : b.state !== "waiting") return obsolete();
		if (!cmd.childRunId && b.deadline_ms > now) invalid("Barrier deadline is still in the future.");
		for (const m of expired) {
			finishMember(
				m,
				"timed_out",
				digest([requestId, m.child_run_id]),
				cmd.childRunId ? "Assignment contract deadline expired." : "Parent wait deadline expired.",
			);
			enqueue("abort", m.child_run_id, m.child_thread_id, {
				barrierId: b.id,
				childRunId: m.child_run_id,
			});
		}
		if (cmd.childRunId) {
			if (!expired[0]) return obsolete();
			const waiter = barrier(expired[0].wait_id);
			touch(waiter && reconcile(waiter) ? "running" : mission.state);
			return receipt("accepted");
		}
		collect(b.id);
		tx.run(
			"UPDATE barriers SET state=?,revision=revision+1 WHERE id=?",
			b.mode === "sleep" ? "satisfied" : "timed_out",
			b.id,
		);
		enqueue("wake", b.id, b.parent_thread_id, {
			barrierId: b.id,
			parentTaskId: b.parent_task_id,
			deadlineMs: b.deadline_ms,
			outcomes: waitingMembers(b.id).map(describeMember),
		});
		touch("running");
		return receipt("accepted");
	}
	const member = members(b.id).find(
		(m) => m.child_thread_id === cmd.childThreadId && m.child_run_id === cmd.childRunId,
	);
	if (!member) return denied();
	if (cmd.op === "send_input") {
		if (
			(grant.threadId !== b.parent_thread_id && grant.threadId !== member.child_thread_id) ||
			member.terminal_state !== null
		)
			denied();
		const recipient =
			grant.threadId === member.child_thread_id ? b.parent_thread_id : member.child_thread_id;
		const { targetTask, waitId } = routeQuestion(
			tx,
			{ id: mission.id, generation },
			b,
			member,
			recipient,
			cmd.taskId,
		);
		enqueue("input", requestId, recipient, {
			barrierId: waitId,
			...(targetTask ? { parentTaskId: targetTask, toParent: true } : {}),
			childRunId: member.child_run_id,
			message: cmd.message,
			...(recipient === b.parent_thread_id ? { from: grant.threadId } : {}),
		});
		return receipt("accepted", mission.revision);
	}
	if (cmd.op === "close_agent" && grant.threadId !== b.parent_thread_id) denied();
	if (
		cmd.op === "mission_member_result" &&
		(grant.threadId !== member.child_thread_id ||
			cmd.childEpoch !== member.expected_epoch ||
			requestId !== cmd.requestId)
	)
		denied();
	const hash =
		cmd.op === "close_agent"
			? digest(["cancelled", cmd.childRunId])
			: digest([
					cmd.outcome,
					cmd.childEpoch,
					cmd.evidenceDigest,
					...(cmd.summary ? [cmd.summary] : []),
					...(cmd.refusal ? [cmd.refusal] : []),
				]);
	if (member.terminal_state !== null) {
		if (member.receipt_digest === hash) return receipt("duplicate", mission.revision);
		if (member.terminal_state === "timed_out" || member.terminal_state === "cancelled")
			return obsolete();
		return conflict("Conflicting terminal evidence.");
	}
	if (cmd.op === "mission_member_result" && cmd.refusal) {
		if (cmd.outcome !== "failed") invalid("A model refusal requires a failed assignment.");
		tx.run("INSERT INTO mission_member_refusals VALUES(?,?,?)", b.id, cmd.childRunId, cmd.refusal);
	}
	const outcome = cmd.op === "close_agent" ? "cancelled" : cmd.outcome;
	finishMember(
		member,
		outcome,
		hash,
		cmd.op === "close_agent"
			? "Parent closed this assignment."
			: (cmd.summary ?? cmd.refusal ?? cmd.outcome),
	);
	if (cmd.op === "mission_member_result" && outcome === "succeeded") {
		const seat = contractOf(member).standingSeat;
		if (seat)
			mintStandingDelivery(
				tx,
				seat.id,
				member.child_thread_id,
				cmd.evidenceDigest,
				cmd.summary,
				now,
			);
	}
	if (cmd.op === "close_agent") enqueue("abort", cmd.childRunId, cmd.childThreadId, cmd);
	retryHeldLaunches(tx, now);
	const ready = reconcile(barrier(member.wait_id) ?? b);
	touch(ready ? "running" : mission.state);
	return receipt("accepted");
}
