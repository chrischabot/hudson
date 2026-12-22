import {
	AgentConnection,
	AgentHold,
	AgentRef,
	type StageKind,
	type TeamRequest,
	TeamStageRequest,
} from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { WorkerContract } from "@hudson/protocol/executive";
import { EXTERNAL_HARNESS_DESCRIPTORS } from "@hudson/protocol/harness-models";
import { HostId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { findModel, namesText, readAgentName } from "./agent-match.ts";
import { openOrFoldDecisionSync } from "./decisions.ts";
import { validateStageDag } from "./frontstage.ts";
import { RefusalSignal } from "./refusals.ts";

const Target = Schema.Struct({ hostId: HostId, agent: AgentRef, name: Schema.NonEmptyString });
type Target = typeof Target.Type;
const Ask = Schema.Struct({
	decisionId: Schema.NonEmptyString,
	options: Schema.Array(
		Schema.Struct({
			label: Schema.NonEmptyString,
			target: Target,
			scope: Schema.Literals(["project", "mission"]),
		}),
	),
});
const Stage = Schema.Struct({
	asked: TeamStageRequest,
	native: Schema.Boolean,
	target: Schema.NullOr(Target),
	hold: Schema.NullOr(AgentHold),
	ask: Schema.NullOr(Ask),
});
type Stage = typeof Stage.Type;
const Stages = Schema.fromJsonString(Schema.Array(Stage));
const Connection = Schema.fromJsonString(AgentConnection);

interface MissionPlan {
	readonly revision: number;
	readonly showFirst: boolean;
	readonly stages: readonly Stage[];
}

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_args", { detail });
};

export const connectionName = (connection: Pick<AgentConnection, "harness" | "label">) => {
	const product = EXTERNAL_HARNESS_DESCRIPTORS[connection.harness].displayName.replace(
		/^OpenAI | CLI$/gu,
		"",
	);
	return connection.label === product ? product : `${product} · ${connection.label}`;
};

export const knownAgents = (tx: SqliteReadSyncTx): readonly AgentConnection[] =>
	tx
		.all<{ body_json: string }>(
			"SELECT body_json FROM project_agents ORDER BY host_id,harness,profile_id",
		)
		.map((row) => Schema.decodeUnknownSync(Connection)(row.body_json));

export function agentAllowed(
	tx: SqliteReadSyncTx,
	{ generation, harness, hostId, profileId }: Omit<AgentRef, "model"> & { readonly hostId: string },
	missionId: string,
	now: number,
): boolean {
	return (
		tx.get(
			"SELECT 1 FROM project_agent_grants WHERE host_id=? AND harness=? AND profile_id=? AND generation=? AND mission_id IN ('',?) AND revoked_ms IS NULL AND (expires_ms IS NULL OR expires_ms>?)",
			hostId,
			harness,
			profileId,
			generation,
			missionId,
			now,
		) !== undefined
	);
}

export function readMissionPlan(tx: SqliteReadSyncTx, missionId: string): MissionPlan | undefined {
	const row = tx.get<{ revision: number; show_first: number; stages_json: string }>(
		"SELECT revision,show_first,stages_json FROM mission_plans WHERE mission_id=?",
		missionId,
	);
	return (
		row && {
			revision: row.revision,
			showFirst: row.show_first === 1,
			stages: Schema.decodeUnknownSync(Stages)(row.stages_json),
		}
	);
}

function savePlan(tx: SqliteSyncTx, missionId: string, plan: MissionPlan, now: number): void {
	tx.run(
		"INSERT INTO mission_plans(mission_id,revision,show_first,stages_json,updated_ms) VALUES(?,?,?,?,?) ON CONFLICT(mission_id) DO UPDATE SET revision=excluded.revision,show_first=excluded.show_first,stages_json=excluded.stages_json,updated_ms=excluded.updated_ms",
		missionId,
		plan.revision,
		Number(plan.showFirst),
		canonicalJson(plan.stages),
		now,
	);
}

const open = (hold: AgentHold): Omit<Stage, "asked"> => ({
	native: false,
	target: null,
	hold,
	ask: null,
});

const settled = (target: Target | null): Omit<Stage, "asked"> => ({
	native: target === null,
	target,
	hold: null,
	ask: null,
});

// invariant(mission-control-12): a name that fits more than one connection is never settled by guessing, because each one can have a different payer and see different files.
function resolveStage(
	tx: SqliteReadSyncTx,
	missionId: string,
	asked: TeamStageRequest,
	now: number,
): Omit<Stage, "asked"> & { readonly candidates: readonly Target[] } {
	const named = asked.agent === undefined ? undefined : readAgentName(asked.agent);
	if ((!named && asked.on === undefined) || named?.harness === "native")
		return { ...settled(null), candidates: [] };
	const reachable = knownAgents(tx).filter((connection) =>
		(asked.on ?? []).every((name) =>
			[connection.label, connection.profileId, connection.hostId, connection.hostName].some(
				(value) => namesText(value, name),
			),
		),
	);
	const offers = reachable.flatMap((connection) => {
		const model = findModel(connection, named);
		return model ? [{ connection, model }] : [];
	});
	if (offers.length === 0)
		return {
			...open(
				reachable.some((connection) => connection.harness === named?.harness) ? "model" : "missing",
			),
			candidates: [],
		};
	const effort = asked.reasoning_effort;
	const able = effort ? offers.filter(({ model }) => model.efforts.includes(effort)) : offers;
	if (able.length === 0) return { ...open("effort"), candidates: [] };
	const candidates = able.map(
		({ connection, model }): Target => ({
			hostId: connection.hostId,
			agent: {
				harness: connection.harness,
				profileId: connection.profileId,
				generation: connection.generation,
				model: model.slug,
				...(effort ? { effort } : {}),
			},
			name: model.name,
		}),
	);
	const allowed = candidates.filter((target) =>
		agentAllowed(tx, { hostId: target.hostId, ...target.agent }, missionId, now),
	);
	const choice = tx.get<{ host_id: string; harness: string; profile_id: string }>(
		"SELECT host_id,harness,profile_id FROM project_agent_choices WHERE stage=? AND family=?",
		asked.stage,
		named?.family ?? named?.harness ?? "",
	);
	const chosen = (choice ? allowed : []).find(
		({ agent, hostId }) =>
			hostId === choice?.host_id &&
			agent.harness === choice.harness &&
			agent.profileId === choice.profile_id,
	);
	const [only, ...others] = chosen ? [chosen] : allowed;
	if (only && others.length === 0) return { ...settled(only), candidates: [] };
	const offered = allowed.length > 0 ? allowed : candidates;
	return { ...open(offered.length === 1 ? "approve" : "choose"), candidates: offered };
}

const TASK: Readonly<Record<StageKind, string>> = {
	research: "research this",
	plan: "plan this",
	design: "design this",
	build: "build this",
	write: "write this",
	analyze: "analyze this",
	ops: "operate this",
	integrate: "integrate this",
	review: "review this",
	verify: "verify this",
};

function askAboutStage(
	tx: SqliteSyncTx,
	scope: string,
	mission: { readonly id: string; readonly thread: string },
	asked: TeamStageRequest,
	stage: Omit<Stage, "asked">,
	candidates: readonly Target[],
	now: number,
): Stage["ask"] {
	if (stage.hold !== "choose" && stage.hold !== "approve") return null;
	const known = knownAgents(tx);
	const of = (target: Target) =>
		known.find(
			(connection) =>
				connection.hostId === target.hostId &&
				connection.harness === target.agent.harness &&
				connection.profileId === target.agent.profileId,
		);
	const manyHosts = new Set(candidates.map((target) => target.hostId)).size > 1;
	const label = (target: Target) => {
		const connection = of(target);
		if (!connection) return target.name;
		return `${connectionName(connection)}${manyHosts ? ` · ${connection.hostName}` : ""}`;
	};
	const [first] = candidates;
	if (!first) return null;
	const loose = candidates.map(of).filter((connection) => connection?.isolation === "advisory");
	const question =
		stage.hold === "approve"
			? `Can ${first.name} on ${label(first)} ${TASK[asked.stage]}?`
			: `Which ${asked.agent ?? "agent"} should ${TASK[asked.stage]}?`;
	const options =
		stage.hold === "approve"
			? [
					{ label: "Yes, for this project", target: first, scope: "project" as const },
					{ label: "Just this once", target: first, scope: "mission" as const },
				]
			: candidates.map((target) => ({ label: label(target), target, scope: "project" as const }));
	const labels = options.map((option) => option.label);
	if (new Set(labels).size !== labels.length)
		refuse("Two connections have the same name. Rename one in Settings first.");
	const decisionId = `agent-${sha256Hex(canonicalJson([mission.id, asked, candidates])).slice(0, 40)}`;
	openOrFoldDecisionSync(tx, {
		scope,
		id: decisionId,
		foldKey: decisionId,
		askerId: mission.thread,
		authority: "owner",
		question,
		options: labels,
		...(stage.hold === "approve" ? { recommendation: "Yes, for this project" } : {}),
		card: {
			context: [
				"It gets the brief and the files for this step.",
				...(loose.length > 0
					? [
							`${[...new Set(loose.map((connection) => (connection ? connectionName(connection) : "")))].join(" and ")} can also read other files on ${loose[0]?.hostName ?? "that computer"} while it works.`,
						]
					: []),
			],
		},
		nowMs: now,
	});
	return { decisionId, options };
}

function settleStage(
	tx: SqliteSyncTx,
	scope: string,
	mission: { readonly id: string; readonly thread: string },
	asked: TeamStageRequest,
	now: number,
): Stage {
	const { candidates, ...stage } = resolveStage(tx, mission.id, asked, now);
	return { asked, ...stage, ask: askAboutStage(tx, scope, mission, asked, stage, candidates, now) };
}

export function planTeam(
	tx: SqliteSyncTx,
	scope: string,
	mission: { readonly id: string; readonly thread: string },
	team: TeamRequest,
	now: number,
): void {
	const kinds = team.stages.map((stage) => stage.stage);
	if (new Set(kinds).size !== kinds.length)
		refuse("Give each kind of work one entry with its count.");
	if (team.stages.some((stage) => stage.dependsOn && stage.dependsOn.length > 0)) {
		validateStageDag(
			team.stages.map((stage) => ({
				stage: stage.stage,
				dependsOn: stage.dependsOn ?? [],
			})),
		);
	}
	savePlan(
		tx,
		mission.id,
		{
			revision: 1,
			showFirst: team.show_first === true,
			stages: team.stages.map((asked) => settleStage(tx, scope, mission, asked, now)),
		},
		now,
	);
}

interface PlacedMember {
	readonly barrier_id: string;
	readonly child_thread_id: string;
	readonly child_run_id: string;
	readonly contract_json: string;
	readonly terminal_state: string | null;
}

export const stageMembers = (tx: SqliteReadSyncTx, missionId: string, stage: string) =>
	tx
		.all<PlacedMember>(
			"SELECT w.barrier_id,w.child_thread_id,w.child_run_id,w.contract_json,w.terminal_state FROM barrier_members w JOIN barriers b ON b.id=w.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE m.id=? AND m.current=1 AND json_extract(w.contract_json,'$.stage')=? ORDER BY w.rowid",
			missionId,
			stage,
		)
		.map((row) => ({ row, contract: JSON.parse(row.contract_json) as WorkerContract }));

export const latestBySlot = (members: ReturnType<typeof stageMembers>) => {
	const slots = new Map<number, (typeof members)[number]>();
	for (const member of members)
		if (member.contract.slot !== undefined) slots.set(member.contract.slot, member);
	return slots;
};

const publishedIn = (tx: SqliteReadSyncTx, missionId: string, digest: string) =>
	tx.get("SELECT 1 FROM mission_artifacts WHERE mission=? AND digest=?", missionId, digest) !==
	undefined;

const gaveVerdict = (tx: SqliteReadSyncTx, missionId: string, runId: string) =>
	tx.get("SELECT 1 FROM mission_reviews WHERE mission_id=? AND run_id=?", missionId, runId) !==
	undefined;

// invariant(mission-control-11): Home fills in who does a planned step and which slot it is. The orchestrator chooses the work, never a different agent, payer or machine.
export function assignStage(
	tx: SqliteReadSyncTx,
	missionId: string,
	contract: WorkerContract,
	isInput: (digest: string) => boolean,
): WorkerContract {
	for (const digest of contract.inputs ?? [])
		if (!publishedIn(tx, missionId, digest) && !isInput(digest))
			refuse(`${digest} was not published in this mission.`);
	const { agent: _agent, slot: wanted, waiting: _waiting, ...given } = contract;
	const plan = readMissionPlan(tx, missionId);
	const kind = given.stage;
	if (!kind) {
		const next = plan?.stages.map((stage) => stage.asked.stage).join(" or ");
		if (plan?.stages.length && given.role !== "staff")
			refuse(`Set stage to ${next}, or to integrate for the one worker that combines results.`);
		return given;
	}
	if (kind === "integrate") {
		if (stageMembers(tx, missionId, kind).some(({ row }) => row.terminal_state === null))
			refuse("One worker is already combining the results.");
		return given;
	}
	const stage = plan?.stages.find((entry) => entry.asked.stage === kind);
	if (!stage) return given;
	const reviewing = kind === "review";
	if (reviewing && given.role !== "reviewer") refuse("A review needs agent_type reviewer.");
	if (kind === "build" && given.role === "reviewer") refuse("A reviewer cannot build.");
	const version = given.inputs?.[0];
	if (reviewing && given.inputs?.length !== 1)
		refuse("Give a reviewer the digest of the one combined version it should check in inputs.");
	const slots = latestBySlot(stageMembers(tx, missionId, kind));
	const done = ({ contract: prior, row }: NonNullable<ReturnType<typeof slots.get>>) =>
		row.terminal_state === "succeeded" &&
		(!reviewing || (prior.inputs?.[0] === version && gaveVerdict(tx, missionId, row.child_run_id)));
	const free = Array.from({ length: stage.asked.count }, (_, index) => index + 1).filter((slot) => {
		const prior = slots.get(slot);
		return !prior || (prior.row.terminal_state !== null && !done(prior));
	});
	const slot = wanted ?? free[0];
	const prior = slot === undefined ? undefined : slots.get(slot);
	if (slot === undefined || slot > stage.asked.count)
		return refuse(
			reviewing
				? `All ${stage.asked.count} reviews of this version are assigned.`
				: `All ${stage.asked.count} workers are assigned. To redo one, pass its slot.`,
		);
	if (prior && prior.row.terminal_state === null)
		refuse(`Slot ${slot} is still working. Send it a message or close it first.`);
	if (reviewing && prior && done(prior)) refuse(`Slot ${slot} already reviewed this version.`);
	return {
		...given,
		slot,
		...(stage.target ? { targetHostId: stage.target.hostId, agent: stage.target.agent } : {}),
		...(stage.hold ? { waiting: stage.hold } : {}),
	};
}

// invariant(mission-control-11): only a launch the other computer is known to have turned down may move to a different agent. One that went unanswered could already be running there.
function rebindMembers(
	tx: SqliteSyncTx,
	missionId: string,
	{ asked, hold, target }: Stage,
	now: number,
	refused = "",
): number {
	let moved = 0;
	for (const { contract, row } of stageMembers(tx, missionId, asked.stage)) {
		const launch = tx.get<{ event_key: string; payload_json: string }>(
			"SELECT event_key,payload_json FROM mission_outbox o WHERE kind='launch' AND target_thread_id=? AND (state='ready' OR (state='leased' AND target_thread_id=?)) AND (json_extract(payload_json,'$.contract.waiting') IS NOT NULL OR EXISTS(SELECT 1 FROM mission_member_holds h WHERE h.child_thread_id=o.target_thread_id AND h.code<>'offline'))",
			row.child_thread_id,
			refused,
		);
		if (row.terminal_state !== null || !launch) continue;
		const { agent: _agent, waiting: _waiting, ...kept } = contract;
		const next = {
			...kept,
			...(target ? { targetHostId: target.hostId, agent: target.agent } : {}),
			...(hold ? { waiting: hold } : {}),
		};
		const payload = canonicalJson({ ...JSON.parse(launch.payload_json), contract: next });
		tx.run(
			"UPDATE mission_placements SET host_id=? WHERE thread_id=? AND epoch=1",
			next.targetHostId,
			row.child_thread_id,
		);
		tx.run(
			"UPDATE barrier_members SET target_host_id=?,contract_json=?,contract_digest=? WHERE barrier_id=? AND child_thread_id=? AND child_run_id=?",
			next.targetHostId,
			canonicalJson(next),
			sha256Hex(canonicalJson(next)),
			row.barrier_id,
			row.child_thread_id,
			row.child_run_id,
		);
		tx.run(
			"UPDATE mission_outbox SET payload_json=?,digest=?,due_ms=? WHERE event_key=?",
			payload,
			sha256Hex(payload),
			now,
			launch.event_key,
		);
		moved += 1;
	}
	return moved;
}

export function reopenStage(
	tx: SqliteSyncTx,
	scope: string,
	missionId: string,
	{ stage: kind, threadId }: { readonly stage: string | undefined; readonly threadId: string },
	now: number,
): void {
	const plan = readMissionPlan(tx, missionId);
	if (!plan?.stages.some((stage) => stage.asked.stage === kind && stage.target)) return;
	savePlan(
		tx,
		missionId,
		{
			...plan,
			stages: plan.stages.map((stage) =>
				stage.asked.stage === kind ? { ...stage, target: null, hold: "approve" as const } : stage,
			),
		},
		now,
	);
	resettleStages(tx, scope, now, threadId);
}

const currentMission = (tx: SqliteReadSyncTx, missionId: string) =>
	tx.get<{ id: string; thread: string }>(
		"SELECT id,mission_thread_id AS thread FROM missions WHERE id=? AND current=1 AND state NOT IN ('settled','cancelled','superseded')",
		missionId,
	);

const withdraw = (tx: SqliteSyncTx, decisionId: string, now: number) =>
	tx.run(
		"UPDATE decisions SET state='withdrawn',version=version+1,updated_at=? WHERE id=? AND state='open'",
		now,
		decisionId,
	);

// invariant(mission-control-12): a stage that could not start is looked at again whenever the connections change, so signing in or approving once is enough to continue.
export function resettleStages(
	tx: SqliteSyncTx,
	scope: string,
	now: number,
	refused?: string,
): void {
	for (const { mission_id } of tx.all<{ mission_id: string }>(
		"SELECT p.mission_id FROM mission_plans p JOIN missions m ON m.id=p.mission_id AND m.current=1 WHERE m.state NOT IN ('settled','cancelled','superseded') AND EXISTS(SELECT 1 FROM json_each(p.stages_json) s WHERE json_extract(s.value,'$.hold') IS NOT NULL)",
	)) {
		const plan = readMissionPlan(tx, mission_id);
		const mission = currentMission(tx, mission_id);
		if (!plan || !mission) continue;
		const stages = plan.stages.map((stage) =>
			stage.hold ? settleStage(tx, scope, mission, stage.asked, now) : stage,
		);
		if (canonicalJson(stages) === canonicalJson(plan.stages)) continue;
		savePlan(tx, mission_id, { ...plan, revision: plan.revision + 1, stages }, now);
		for (const { ask } of plan.stages)
			if (ask && !stages.some((stage) => stage.ask?.decisionId === ask.decisionId))
				withdraw(tx, ask.decisionId, now);
		for (const stage of stages)
			if (!stage.native) rebindMembers(tx, mission_id, stage, now, refused);
	}
}

export function allowAgent(
	tx: SqliteSyncTx,
	agent: Pick<AgentRef, "generation" | "harness" | "profileId"> & { readonly hostId: string },
	missionId: string,
	actor: string,
	now: number,
): void {
	tx.run(
		"INSERT INTO project_agent_grants(host_id,harness,profile_id,mission_id,generation,granted_by,granted_ms) VALUES(?,?,?,?,?,?,?) ON CONFLICT(host_id,harness,profile_id,mission_id) DO UPDATE SET generation=excluded.generation,granted_by=excluded.granted_by,granted_ms=excluded.granted_ms,expires_ms=NULL,revoked_ms=NULL",
		agent.hostId,
		agent.harness,
		agent.profileId,
		missionId,
		agent.generation,
		actor,
		now,
	);
}

export function revokeAgent(
	tx: SqliteSyncTx,
	agent: Pick<AgentRef, "harness" | "profileId"> & { readonly hostId: string },
	now: number,
): void {
	tx.run(
		"UPDATE project_agent_grants SET revoked_ms=? WHERE host_id=? AND harness=? AND profile_id=? AND revoked_ms IS NULL",
		now,
		agent.hostId,
		agent.harness,
		agent.profileId,
	);
}

function ensureWideStageChoicesTable(tx: SqliteSyncTx): void {
	const existing = tx.get<{ sql: string }>(
		"SELECT sql FROM sqlite_schema WHERE type='table' AND name='project_agent_choices'",
	);
	if (!existing || existing.sql.includes("'research'")) return;
	tx.run(
		"CREATE TABLE project_agent_choices_v2(stage TEXT NOT NULL CHECK(stage IN ('research','plan','design','build','write','analyze','ops','integrate','review','verify')),family TEXT NOT NULL,host_id TEXT NOT NULL,harness TEXT NOT NULL,profile_id TEXT NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(stage,family)) STRICT, WITHOUT ROWID",
	);
	tx.run(
		"INSERT OR IGNORE INTO project_agent_choices_v2(stage,family,host_id,harness,profile_id,updated_ms) SELECT stage,family,host_id,harness,profile_id,updated_ms FROM project_agent_choices",
	);
	tx.run("DROP TABLE project_agent_choices");
	tx.run("ALTER TABLE project_agent_choices_v2 RENAME TO project_agent_choices");
}

function chooseAgent(
	tx: SqliteSyncTx,
	stage: StageKind,
	family: string,
	agent: Pick<AgentRef, "harness" | "profileId"> & { readonly hostId: string },
	now: number,
): void {
	ensureWideStageChoicesTable(tx);
	tx.run(
		"INSERT INTO project_agent_choices(stage,family,host_id,harness,profile_id,updated_ms) VALUES(?,?,?,?,?,?) ON CONFLICT(stage,family) DO UPDATE SET host_id=excluded.host_id,harness=excluded.harness,profile_id=excluded.profile_id,updated_ms=excluded.updated_ms",
		stage,
		family,
		agent.hostId,
		agent.harness,
		agent.profileId,
		now,
	);
}

export interface StageChange {
	readonly missionId: string;
	readonly stage: StageKind;
	readonly revision: number;
	readonly agent: (AgentRef & { readonly hostId: string }) | null;
	readonly remember: boolean;
}

// invariant(mission-control-11): changing who does a step reaches only the workers that have not started. Work that is running or finished keeps its author.
export function changeStage(
	tx: SqliteSyncTx,
	{ agent, missionId, remember, revision, stage: kind }: StageChange,
	actor: string,
	now: number,
): { readonly revision: number; readonly changed: number; readonly kept: number } {
	const plan = readMissionPlan(tx, missionId);
	const prior = plan?.stages.find((stage) => stage.asked.stage === kind);
	if (!plan || !prior || !currentMission(tx, missionId))
		throw new RefusalSignal("not_found", { detail: "This work has already ended." });
	if (plan.revision !== revision)
		throw new RefusalSignal("stale_revision", {
			detail: "The team changed while you were choosing. Look again before you change it.",
		});
	const { count } = prior.asked;
	let next: Stage = { asked: { stage: kind, count }, ...settled(null) };
	if (agent) {
		const { effort, generation, harness, hostId, model: slug, profileId } = agent;
		const connection = knownAgents(tx).find(
			(entry) =>
				entry.hostId === hostId && entry.harness === harness && entry.profileId === profileId,
		);
		const model = connection?.models.find((entry) => entry.slug === slug);
		if (!connection || !model || connection.generation !== generation)
			return refuse("That account or model has changed. Choose it again.");
		if (effort && !model.efforts.includes(effort))
			refuse(`${model.name} does not offer that effort.`);
		allowAgent(tx, agent, remember ? "" : missionId, actor, now);
		if (remember) chooseAgent(tx, kind, model.family ?? harness, agent, now);
		next = {
			asked: {
				stage: kind,
				count,
				agent: slug,
				on: [profileId, hostId],
				...(effort ? { reasoning_effort: effort } : {}),
			},
			...settled({
				hostId: connection.hostId,
				agent: { harness, profileId, generation, model: slug, ...(effort ? { effort } : {}) },
				name: model.name,
			}),
		};
	}
	if (prior.ask) withdraw(tx, prior.ask.decisionId, now);
	savePlan(
		tx,
		missionId,
		{
			...plan,
			revision: revision + 1,
			stages: plan.stages.map((stage) => (stage === prior ? next : stage)),
		},
		now,
	);
	const changed = rebindMembers(tx, missionId, next, now);
	const placed = latestBySlot(stageMembers(tx, missionId, kind)).size;
	return { revision: revision + 1, changed: count - placed + changed, kept: placed - changed };
}

export function answerAgentQuestion(
	tx: SqliteSyncTx,
	scope: string,
	answer: { readonly decisionId: string; readonly option: string; readonly actor: string },
	now: number,
): void {
	const plan = tx.get<{ mission_id: string }>(
		"SELECT p.mission_id FROM mission_plans p,json_each(p.stages_json) s WHERE json_extract(s.value,'$.ask.decisionId')=? LIMIT 1",
		answer.decisionId,
	);
	const stage =
		plan &&
		readMissionPlan(tx, plan.mission_id)?.stages.find(
			(entry) => entry.ask?.decisionId === answer.decisionId,
		);
	const picked = stage?.ask?.options.find((option) => option.label === answer.option);
	if (!plan || !stage || !picked) return;
	const agent = { hostId: picked.target.hostId, ...picked.target.agent };
	allowAgent(tx, agent, picked.scope === "project" ? "" : plan.mission_id, answer.actor, now);
	const named = stage.asked.agent === undefined ? undefined : readAgentName(stage.asked.agent);
	if (stage.hold === "choose")
		chooseAgent(tx, stage.asked.stage, named?.family ?? named?.harness ?? "", agent, now);
	resettleStages(tx, scope, now);
}

export function recordAgents(
	tx: SqliteSyncTx,
	scope: string,
	hostId: string,
	connections: readonly AgentConnection[],
	now: number,
): void {
	const known = knownAgents(tx).filter((connection) => connection.hostId === hostId);
	const next = connections.toSorted(
		(a, b) => a.harness.localeCompare(b.harness) || a.profileId.localeCompare(b.profileId),
	);
	if (canonicalJson(known) !== canonicalJson(next)) {
		tx.run("DELETE FROM project_agents WHERE host_id=?", hostId);
		for (const connection of next)
			tx.run(
				"INSERT INTO project_agents(host_id,harness,profile_id,generation,body_json,observed_ms) VALUES(?,?,?,?,?,?)",
				hostId,
				connection.harness,
				connection.profileId,
				connection.generation,
				canonicalJson(connection),
				now,
			);
	}
	resettleStages(tx, scope, now);
}
