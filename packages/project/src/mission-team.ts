import type { AgentHold } from "@hudson/protocol/agents";
import { WorkerContract } from "@hudson/protocol/executive";
import type { TeamPlan } from "@hudson/protocol/ssp/agents";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { connectionName, knownAgents, readMissionPlan } from "./mission-plan.ts";
import { reviewOf } from "./mission-reviews.ts";

const TEAM_LIMIT = 64;
const Contract = Schema.fromJsonString(WorkerContract);
const Result = Schema.fromJsonString(Schema.Struct({ summary: Schema.optionalKey(Schema.String) }));

interface TeamMember {
	readonly threadId: string;
	readonly hostId: string;
	readonly role: "orchestrator" | "builder" | "integrator" | "reviewer" | "specialist";
	readonly state: "waiting" | "working" | "asking" | "finished" | "failed" | "stopped";
	readonly task: string;
	readonly result: string;
	readonly lastAt: number | null;
	readonly agent: { readonly harness: string; readonly name: string } | null;
	readonly slot: number | null;
	readonly hold: AgentHold | null;
	readonly verdict: "approved" | "changes_requested" | "approved_with_caveats" | null;
}

const ENDS: Readonly<Record<string, TeamMember["state"]>> = {
	succeeded: "finished",
	failed: "failed",
	timed_out: "failed",
	cancelled: "stopped",
};

const ROLE_ORDER: Readonly<Record<TeamMember["role"], number>> = {
	orchestrator: 0,
	builder: 1,
	specialist: 2,
	integrator: 3,
	reviewer: 4,
};

const roleOf = (contract: WorkerContract | undefined): TeamMember["role"] => {
	if (contract?.stage === "integrate") return "integrator";
	if (contract?.role === "staff") return "specialist";
	return contract?.role === "reviewer" ? "reviewer" : "builder";
};

export function readMissionTeam(tx: SqliteReadSyncTx, missionId: string): readonly TeamMember[] {
	const mission = tx.get<{
		generation: number;
		thread: string;
		host: string;
		state: string;
		updated_ms: number;
	}>(
		"SELECT m.generation,m.mission_thread_id AS thread,p.host_id AS host,m.state,m.updated_ms FROM missions m JOIN mission_placements p ON p.thread_id=m.mission_thread_id WHERE m.id=? AND m.current=1",
		missionId,
	);
	if (!mission) return [];
	const names = new Map(
		knownAgents(tx).flatMap((connection) =>
			connection.models.map(
				(model) => [`${connection.harness}/${model.slug}`, model.name] as const,
			),
		),
	);
	const members = tx.all<{
		thread: string;
		host: string;
		run: string;
		contract: string;
		ended: string | null;
		result: string | null;
		asking: number;
		hold: AgentHold | null;
		last: number | null;
	}>(
		`SELECT w.child_thread_id AS thread,w.target_host_id AS host,w.child_run_id AS run,w.contract_json AS contract,w.terminal_state AS ended,w.result_json AS result,
		EXISTS(SELECT 1 FROM mission_questions q WHERE q.mission_id=m.id AND q.generation=m.generation AND q.child_thread_id=w.child_thread_id AND q.child_run_id=w.child_run_id AND q.answered=0) AS asking,
		(SELECT h.code FROM mission_member_holds h WHERE h.barrier_id=w.barrier_id AND h.child_thread_id=w.child_thread_id AND h.child_run_id=w.child_run_id) AS hold,
		coalesce((SELECT t.settled_ms FROM executive_member_terminals t WHERE t.barrier_id=w.barrier_id AND t.child_thread_id=w.child_thread_id AND t.child_run_id=w.child_run_id),(SELECT g.completed_ms FROM mission_worker_progress g WHERE g.mission_id=m.id AND g.generation=m.generation AND g.thread_id=w.child_thread_id AND g.run_id=w.child_run_id)) AS last
		FROM missions m JOIN barriers b ON b.mission_id=m.id AND b.generation=m.generation JOIN barrier_members w ON w.barrier_id=b.id
		WHERE m.id=? AND m.current=1 ORDER BY w.rowid LIMIT ?`,
		missionId,
		TEAM_LIMIT,
	);
	const mapped = members.map((row): TeamMember => {
		const contract = Option.getOrUndefined(Schema.decodeUnknownOption(Contract)(row.contract));
		const result = Option.getOrUndefined(Schema.decodeUnknownOption(Result)(row.result));
		const agent = contract?.agent;
		return {
			threadId: row.thread,
			hostId: row.host,
			role: roleOf(contract),
			state:
				row.ended !== null
					? (ENDS[row.ended] ?? "stopped")
					: row.asking
						? "asking"
						: row.hold
							? "waiting"
							: "working",
			task: contract?.message ?? "",
			result: result?.summary ?? "",
			lastAt: row.last,
			agent: agent
				? {
						harness: agent.harness,
						name: names.get(`${agent.harness}/${agent.model}`) ?? agent.model,
					}
				: null,
			slot: contract?.slot ?? null,
			hold: row.ended === null ? row.hold : null,
			verdict:
				contract?.role === "reviewer"
					? (reviewOf(tx, missionId, mission.generation, row.run)?.disposition ?? null)
					: null,
		};
	});
	mapped.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
	return [
		{
			threadId: mission.thread,
			hostId: mission.host,
			role: "orchestrator",
			state:
				mission.state === "settled"
					? "finished"
					: mission.state === "cancelled"
						? "stopped"
						: "working",
			task: "",
			result: "",
			lastAt: mission.updated_ms,
			agent: null,
			slot: null,
			hold: null,
			verdict: null,
		},
		...mapped,
	];
}

export function readTeamPlan(tx: SqliteReadSyncTx, missionId: string): TeamPlan | null {
	const plan = readMissionPlan(tx, missionId);
	if (!plan) return null;
	const team = readMissionTeam(tx, missionId);
	const known = knownAgents(tx);
	return {
		missionId,
		revision: plan.revision,
		showFirst: plan.showFirst,
		stages: plan.stages.map(({ ask, asked, hold, native, target }) => {
			const role = asked.stage === "review" ? "reviewer" : "builder";
			const connection = known.find(
				(entry) =>
					entry.hostId === target?.hostId &&
					entry.harness === target.agent.harness &&
					entry.profileId === target.agent.profileId,
			);
			return {
				stage: asked.stage,
				count: asked.count,
				name: native ? "Hudson" : (target?.name ?? asked.agent ?? asked.on?.[0] ?? "Hudson"),
				harness: native ? "native" : (target?.agent.harness ?? "unknown"),
				connection: target
					? {
							hostId: target.hostId,
							harness: target.agent.harness,
							profileId: target.agent.profileId,
							model: target.agent.model,
							effort: target.agent.effort ?? null,
							account: connection ? connectionName(connection) : target.name,
						}
					: null,
				hold:
					hold ??
					team.find((member) => member.role === role && member.hold && member.hold !== "queued")
						?.hold ??
					null,
				decisionId: ask?.decisionId ?? null,
			};
		}),
	};
}
