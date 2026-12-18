import { encodeUlidAt } from "@hudson/channels/profiles";
import { AssignmentStage } from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { MissionCommand, StandingMissionSeat } from "@hudson/protocol/executive";
import { Domain } from "@hudson/protocol/executive-connectors";
import {
	type ExternalHarnessKind,
	ModelSelectionRequestSchema,
} from "@hudson/protocol/harness-models";
import { HostId } from "@hudson/protocol/ids";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

const partOf = (args: Readonly<Record<string, unknown>>) =>
	args.part === undefined ? {} : { part: args.part };

export interface MissionBinding {
	thread_id: string;
	mission_id: string;
	generation: number;
	project_id: string;
	home_host_id: string;
	role: string;
	barrier_id: string | null;
	run_id: string | null;
	contract_json: string;
	active: number;
}
const tools = Schema.Literals([
	"spawn_agent",
	"await",
	"send_input",
	"close_agent",
	"mission_settle",
	"mission_artifact_publish",
	"mission_artifact_read",
	"work_review",
]);
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const invocation = Schema.Struct({
	tool: tools,
	args: Schema.Record(Schema.String, Schema.Json),
	taskId: positive,
	taskCreatedMs: positive,
	callId: Schema.NonEmptyString,
	missionId: Schema.String,
	generation: positive,
	runId: Schema.optionalKey(Schema.NonEmptyString),
});
const contractDurationMs = 24 * 3600_000;
const spawnArgs = Schema.Struct({
	contract_timeout_s: Schema.optionalKey(
		Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 86400 })),
	),
	message: Schema.NonEmptyString,
	target_host: Schema.optionalKey(HostId),
	standing_seat: Schema.optionalKey(StandingMissionSeat),
	remaining_depth: Schema.optionalKey(Schema.Literals([0, 1])),
	agent_type: Schema.optionalKey(
		Schema.Literals(["worker", "explorer", "reviewer", "verifier", "specialist"]),
	),
	read_domains: Schema.optionalKey(Schema.Array(Domain).check(Schema.isMaxLength(15))),
	write_paths: Schema.optionalKey(Schema.Array(Schema.String)),
	stage: Schema.optionalKey(AssignmentStage),
	slot: Schema.optionalKey(positive),
	inputs: Schema.optionalKey(Schema.Array(Schema.String)),
	...ModelSelectionRequestSchema.fields,
});
interface Group {
	barrier_id: string;
	deadline_ms: number;
	sealed: number;
}
export interface HostSpawnRequest {
	readonly threadId: string;
	readonly accountId: string | null;
	readonly projectId?: string | null;
	readonly title: string;
	readonly hostId: string;
	readonly directoryPath: string;
	readonly initialPrompt?: string;
	readonly parentThreadId?: string;
	readonly profileId?: string;
	readonly model?: string;
	readonly thinkingLevel?: string;
	readonly outside?: {
		readonly harness: ExternalHarnessKind;
		readonly externalBinary: string;
		readonly agent: {
			readonly model: string;
			readonly effort?: string;
			readonly directory: string | null;
			readonly imported: boolean;
			readonly scratch: string;
		};
	};
	readonly role?: string;
	readonly binding?: {
		readonly projectId: string;
		readonly homeHostId: string;
		readonly missionId: string;
		readonly generation: number;
		readonly role: string;
		readonly barrierId: unknown;
		readonly runId: unknown;
		readonly contract: unknown;
		readonly eventKey: string;
		readonly epoch: number;
		readonly digest: string;
	};
}
export const buildLaunchRecord = ({
	outside,
	profileId,
	thinkingLevel,
}: Pick<HostSpawnRequest, "outside" | "profileId" | "thinkingLevel">): Record<string, unknown> => ({
	...(profileId ? { profileId } : {}),
	...(thinkingLevel ? { thinkingLevel } : {}),
	...(outside ? { externalBinary: outside.externalBinary, agent: outside.agent } : {}),
});
export const withoutAgent = (launch: string): string => {
	const { agent: _agent, ...kept } = JSON.parse(launch) as Record<string, unknown>;
	return canonicalJson(kept);
};
export const missionUnavailable = (err: { message: string; cause?: unknown }) =>
	err.cause instanceof HostCallError
		? err.cause
		: new HostCallError({ code: "unavailable", message: err.message });
export const missionInvalid = () =>
	new HostCallError({ code: "invalid", message: "Invalid mission request." });
export const missionDenied = () =>
	new HostCallError({
		code: "forbidden",
		message: "Mission assignment, generation or placement is obsolete.",
	});
export const staleRun = (b: MissionBinding, runId: string | undefined) =>
	!!JSON.parse(b.contract_json).standingSeat && b.run_id !== runId;
export const upsertLaunchThinkingLevel = (
	tx: SqliteSyncTx,
	threadId: string,
	profileId: string,
	thinkingLevel: string,
	now: number,
) => {
	const launch = tx.get<{ value_json: string }>(
		"SELECT value_json FROM kv WHERE key=?",
		`runner_launch:${threadId}`,
	);
	tx.run(
		"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
		`runner_launch:${threadId}`,
		canonicalJson({ ...(launch ? JSON.parse(launch.value_json) : {}), profileId, thinkingLevel }),
		now,
	);
};
const FINISHING_TOOLS = new Set(["prompt_publication", "prompt_sources"]);

export const callingRunner = (
	tx: SqliteReadSyncTx,
	tool: string,
	thread: string,
	instance: string,
	epoch: number,
) =>
	tx.get<{ role: string; project_id: string; pid: number }>(
		"SELECT t.role,r.pid,coalesce(t.project_id,t.account_id) AS project_id FROM threads t JOIN runners r USING(thread_id) WHERE t.thread_id=? AND r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND (t.placement_state='here' OR (?=1 AND t.placement_state='migrating_out'))",
		thread,
		instance,
		epoch,
		FINISHING_TOOLS.has(tool) ? 1 : 0,
	);
export const runnerBinding = (
	tx: SqliteReadSyncTx,
	thread: string,
	mission: string,
	generation: number,
	epoch: number,
	instance: string,
) =>
	tx.get<MissionBinding>(
		`SELECT a.* FROM host_mission_assignments a JOIN threads t ON t.thread_id=a.thread_id JOIN runners r ON r.thread_id=t.thread_id WHERE a.thread_id=? AND a.mission_id=? AND a.generation=? AND t.placement_state='here' AND t.placement_epoch=? AND r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch`,
		thread,
		mission,
		generation,
		epoch,
		instance,
	);
export const assignmentFenced = (
	tx: SqliteReadSyncTx,
	project: string,
	mission: string,
	thread: string,
	generation: number,
	run?: unknown,
) =>
	!!tx.get(
		"SELECT 1 FROM host_mission_fences WHERE project_id=? AND mission_id=? AND thread_id=? AND generation>=?",
		project,
		mission,
		thread,
		generation,
	) ||
	(typeof run === "string" &&
		!!tx.get(
			"SELECT 1 FROM host_mission_run_fences WHERE project_id=? AND mission_id=? AND thread_id=? AND generation=? AND run_id=?",
			project,
			mission,
			thread,
			generation,
			run,
		));
const denied = () =>
	new HostCallError({
		code: "forbidden",
		message: "Coordination requires a current mission assignment.",
	});
const bad = () =>
	new HostCallError({ code: "invalid", message: "Invalid assignment tool arguments." });
function groupFor(
	tx: SqliteSyncTx,
	b: MissionBinding,
	task: number,
	now: number,
	wait?: { mode: string; targets: unknown },
) {
	const maxSealed = !wait || wait.mode === "sleep" ? 0 : wait.mode === "all" ? 2 : 1;
	const current = tx.get<Group>(
		"SELECT * FROM host_mission_barriers WHERE thread_id=? AND generation=? AND parent_task_id=? AND sealed<=? ORDER BY sealed, rowid DESC LIMIT 1",
		b.thread_id,
		b.generation,
		task,
		maxSealed,
	);
	if (current && current.sealed < 2) return current;
	if (current && wait?.mode === "all") {
		const record = tx.get<{ command_json: string }>(
			`SELECT command_json FROM host_mission_tool_intents WHERE accepted=1
			AND json_extract(command_json,'$.barrierId')=? AND json_extract(command_json,'$.op')='await'
			ORDER BY rowid LIMIT 1`,
			current.barrier_id,
		);
		const prior =
			record && Schema.decodeUnknownSync(MissionCommand)(JSON.parse(record.command_json));
		if (
			prior?.op === "await" &&
			prior.mode === "wait_all" &&
			prior.missionId === b.mission_id &&
			prior.parentTaskId === task
		) {
			const sameSelection = prior.adoptOutstanding
				? wait.targets === undefined
				: Array.isArray(wait.targets) &&
					wait.targets.every((target) => typeof target === "string") &&
					canonicalJson(wait.targets.toSorted()) === canonicalJson(prior.members.toSorted());
			if (sameSelection) return current;
		}
	}
	const id = encodeUlidAt(now);
	tx.run(
		"INSERT INTO host_mission_barriers VALUES(?,?,?,?,?,0)",
		id,
		b.thread_id,
		b.generation,
		task,
		now + contractDurationMs,
	);
	return { barrier_id: id, deadline_ms: now + contractDurationMs, sealed: 0 };
}
export function makeMissionToolHandler(
	store: HostStoreWorkerService,
	dispatch: (id: string) => Effect.Effect<Record<string, unknown>, HostCallError>,
	onReportQueued?: () => void,
) {
	return (thread: string, instance: string, epoch: number, params: unknown) =>
		Effect.gen(function* () {
			const req = yield* Schema.decodeUnknownEffect(invocation)(params).pipe(Effect.mapError(bad));
			const id = yield* deriveUuidv7ForCause(
				req.taskCreatedMs,
				"hudson/mission/tool",
				thread,
				String(req.taskId),
				req.callId,
			).pipe(Effect.mapError(bad));
			const signature = sha256Hex(canonicalJson(req));
			const plan = yield* store
				.write((tx, now) => {
					const binding = runnerBinding(tx, thread, req.missionId, req.generation, epoch, instance);
					if (!binding?.active || staleRun(binding, req.runId)) throw denied();
					const queue = (command: MissionCommand) => {
						tx.run(
							"INSERT INTO host_mission_reports(request_id,thread_id,project_id,home_host_id,epoch,command_json) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING",
							id,
							thread,
							binding.project_id,
							binding.home_host_id,
							epoch,
							canonicalJson(command),
						);
						return command;
					};
					const prior = tx.get<{ signature: string; command_json: string }>(
						"SELECT signature,command_json FROM host_mission_tool_intents WHERE request_id=?",
						id,
					);
					if (req.tool === "mission_artifact_publish" && req.args.recoverPublication === true) {
						if (!prior) return null;
						const original = Schema.decodeUnknownSync(MissionCommand)(
							JSON.parse(prior.command_json),
						);
						if (
							original.op !== "mission_artifact_publish" ||
							original.missionId !== req.missionId ||
							original.generation !== req.generation ||
							original.actorRunId !== req.runId
						)
							throw denied();
						return queue(original);
					}
					if (prior) {
						if (prior.signature !== signature) throw bad();
						return queue(Schema.decodeUnknownSync(MissionCommand)(JSON.parse(prior.command_json)));
					}
					const common = {
						missionId: binding.mission_id,
						generation: binding.generation,
						...(req.runId ? { actorRunId: req.runId } : {}),
					};
					let command: unknown;
					if (req.tool === "mission_settle") {
						command = { op: "mission_prepare_settlement", ...common, packet: req.args };
					} else if (req.tool === "mission_artifact_read") {
						command = { op: req.tool, ...common, digest: req.args.digest, ...partOf(req.args) };
					} else if (req.tool === "work_review") {
						command = { op: "mission_review", ...common, review: req.args };
					} else if (req.tool === "mission_artifact_publish") {
						command = {
							op: req.tool,
							...common,
							name: req.args.name,
							bytes: req.args.bytes,
							...partOf(req.args),
						};
					} else if (req.tool === "spawn_agent") {
						const args = Schema.decodeUnknownSync(spawnArgs)(req.args);
						const select = Schema.decodeUnknownSync(ModelSelectionRequestSchema)(args);
						const group = groupFor(tx, binding, req.taskId, now);
						const seat = args.standing_seat;
						const target =
							args.target_host ??
							seat?.hostId ??
							tx.get<{ host_id: string }>("SELECT host_id FROM threads WHERE thread_id=?", thread)
								?.host_id;
						const childThreadId = seat?.threadId ?? `thr_${encodeUlidAt(now)}`;
						const role =
							args.agent_type === "reviewer" || args.agent_type === "verifier"
								? "reviewer"
								: (seat || args.agent_type === "specialist") && binding.role === "mission"
									? "staff"
									: "leaf";
						command = {
							op: "spawn_agent",
							...common,
							barrierId: group.barrier_id,
							deadlineMs:
								now +
								(args.contract_timeout_s === undefined
									? contractDurationMs
									: args.contract_timeout_s * 1000),
							parentTaskId: req.taskId,
							contract: {
								targetHostId: target,
								childThreadId,
								childRunId: id,
								epoch: seat?.epoch ?? 1,
								...(seat ? { standingSeat: seat } : {}),
								role,
								message: args.message,
								...(args.read_domains?.length ? { read_domains: args.read_domains } : {}),
								write_paths: args.write_paths ?? [],
								...(args.stage ? { stage: args.stage } : {}),
								...(args.slot ? { slot: args.slot } : {}),
								...(args.inputs?.length ? { inputs: args.inputs } : {}),
								remainingDepth: args.remaining_depth ?? (role === "staff" ? 1 : 0),
								...select,
							},
						};
					} else if (req.tool === "await") {
						const mode = String(req.args.mode ?? "all");
						const group = groupFor(tx, binding, req.taskId, now, {
							mode,
							targets: req.args.targets,
						});
						const members = tx
							.all<{ id: string }>(
								"SELECT json_extract(command_json,'$.contract.childThreadId') AS id FROM host_mission_tool_intents WHERE json_extract(command_json,'$.barrierId')=? AND json_extract(command_json,'$.op')='spawn_agent' AND accepted=1 ORDER BY id",
								group.barrier_id,
							)
							.map((r) => r.id);
						const timeout = req.args.timeout_s;
						const deadlineMs =
							typeof timeout === "number" &&
							Number.isFinite(timeout) &&
							timeout >= 0 &&
							timeout <= 86400
								? now + Math.max(1, Math.ceil(timeout * 1000))
								: now + contractDurationMs;
						command = {
							op: "await",
							...common,
							barrierId: group.barrier_id,
							parentTaskId: req.taskId,
							deadlineMs,
							mode:
								mode === "sleep"
									? "sleep"
									: mode === "n"
										? "wait_n"
										: mode === "any"
											? "wait_any"
											: "wait_all",
							members: req.args.targets ?? members,
							adoptOutstanding: req.args.targets === undefined && mode !== "sleep",
							...(mode === "n" ? { n: req.args.n } : {}),
						};
					} else {
						const target = String(req.args.target ?? "");
						const child = tx.get<{ child: string; run: string; barrier: string }>(
							`SELECT json_extract(command_json,'$.contract.childThreadId') AS child,json_extract(command_json,'$.contract.childRunId') AS run,json_extract(command_json,'$.barrierId') AS barrier FROM host_mission_tool_intents WHERE json_extract(command_json,'$.missionId')=? AND json_extract(command_json,'$.generation')=? AND json_extract(command_json,'$.op')='spawn_agent' AND accepted=1 AND json_extract(command_json,'$.contract.childThreadId')=? ORDER BY rowid DESC LIMIT 1`,
							binding.mission_id,
							binding.generation,
							target,
						);
						if (
							!child &&
							!(
								req.tool === "send_input" &&
								target === "parent" &&
								binding.barrier_id &&
								binding.run_id
							)
						)
							throw denied();
						command = {
							op: req.tool,
							...common,
							barrierId: child?.barrier ?? binding.barrier_id,
							childThreadId: child?.child ?? thread,
							childRunId: child?.run ?? binding.run_id,
							...(req.tool === "send_input"
								? { message: req.args.message, taskId: req.taskId }
								: {}),
						};
					}
					const decoded = Schema.decodeUnknownSync(MissionCommand)(command);
					tx.run(
						"INSERT INTO host_mission_tool_intents(request_id,signature,command_json) VALUES(?,?,?)",
						id,
						signature,
						canonicalJson(decoded),
					);
					return queue(decoded);
				})
				.pipe(Effect.mapError((e) => (e.cause instanceof HostCallError ? e.cause : bad())));
			if (!plan) return { unsent: true };
			onReportQueued?.();
			const res = yield* dispatch(id);
			if (res.status !== "applied")
				return yield* Effect.fail(
					new HostCallError({
						code: "invalid",
						message: `Home refused ${String(res.code ?? "coordination")}${typeof res.detail === "string" ? `: ${res.detail}` : ""}`,
					}),
				);
			const result = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
				res.result,
			);
			if (result.disposition === "obsolete") return yield* denied();
			yield* store
				.write((tx) => {
					tx.run("UPDATE host_mission_tool_intents SET accepted=1 WHERE request_id=?", id);
					if (plan.op === "await")
						tx.run(
							"UPDATE host_mission_barriers SET sealed=max(sealed,?) WHERE barrier_id=?",
							result.disposition === "waiting" ? 1 : 2,
							plan.barrierId,
						);
				})
				.pipe(Effect.mapError(() => bad()));
			return {
				...result,
				...(plan.op === "spawn_agent"
					? {
							target: plan.contract.childThreadId,
							runId: plan.contract.childRunId,
							barrierId: plan.barrierId,
						}
					: {}),
				...(plan.op === "await"
					? { barrierId: plan.barrierId, deadlineMs: result.deadlineMs ?? plan.deadlineMs }
					: {}),
			};
		});
}
