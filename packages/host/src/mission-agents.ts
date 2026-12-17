import { dirname } from "node:path";
import type { MissionDelivery } from "@hudson/project/mission-routing";
import { AgentConnection, AgentHold, TeamRequest } from "@hudson/protocol/agents";
import type { WorkerContract } from "@hudson/protocol/executive";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { AgentConnections } from "./agent-connections.ts";
import { agentWorkspace } from "./agent-folders.ts";
import { HostCallError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";
import type { makeAgentHomeOps } from "./mission-home/agents.ts";
import { type HostSpawnRequest, missionInvalid } from "./mission-tools.ts";

const REFRESH_MS = 10_000;
const Connections = Schema.Struct({ connections: Schema.Array(AgentConnection) });
const Reply = Schema.Struct({
	accepted: Schema.optionalKey(Schema.Boolean),
	hold: Schema.optionalKey(AgentHold),
});

const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join("\n");

const TeamPayload = Schema.Struct({
	message: Schema.optionalKey(Schema.String),
	brief: Schema.optionalKey(Schema.String),
	team: Schema.optionalKey(TeamRequest),
	from: Schema.optionalKey(Schema.String),
	confirmed: Schema.optionalKey(Schema.String),
});

export function missionMessage(payload: Record<string, unknown>): string | undefined {
	const read = Schema.decodeUnknownOption(TeamPayload)(payload);
	if (read._tag === "None") return undefined;
	const { brief, confirmed, from, message, team } = read.value;
	if (from && message) return `Worker ${from} says:\n${message}`;
	const said = message ?? brief;
	const text = said && confirmed ? `${said}\n\nThis could start because: ${confirmed}` : said;
	if (text === undefined || !team) return text;
	const stages = team.stages.map(
		({ agent, count, stage }) =>
			`${stage === "build" ? "Build" : "Review"} with ${count} × ${agent ?? "Hudson"} (stage ${stage}).`,
	);
	return `${text}\n\nThe team the owner asked for:\n${bullets([
		...stages,
		"Hudson fills in the account and computer for each one. A worker that cannot start yet keeps its place and starts by itself.",
		...(team.show_first ? ["The owner sees the result before anything is released."] : []),
	])}`;
}

export function workerMessage(contract: WorkerContract): string {
	const inputs = contract.inputs ?? [];
	if (inputs.length === 0) return contract.message;
	return `${contract.message}\n\n${
		contract.stage === "review"
			? `Check this version only: ${inputs.join(", ")}. Read it with mission_artifact_read, then give one verdict with work_review, without assignmentId.`
			: `Read these with mission_artifact_read: ${inputs.join(", ")}.`
	}`;
}

export function outsideBrief(contract: WorkerContract): string {
	const inputs = contract.inputs ?? [];
	const steps =
		contract.role === "reviewer"
			? [
					`Read the version you are checking with mission_artifact_read: ${inputs.join(", ")}. Check only that one, and change nothing.`,
					"Give one verdict with work_review, without assignmentId. Put each problem in its own finding with what goes wrong because of it.",
					"End with a short summary, under 900 characters.",
				]
			: [
					"Work only in the current folder. Nothing outside it belongs to this job.",
					...(inputs.length > 0
						? [`Read what you need with mission_artifact_read: ${inputs.join(", ")}.`]
						: []),
					"Return the result with mission_artifact_publish, up to four files of 1 MiB each. Files left in the folder are not delivered.",
					"End with a short summary, under 900 characters: what you made, what you checked and what is still open.",
				];
	return `${contract.message}\n\nHow to work on this:\n${bullets([
		...steps,
		"If you cannot go on without an answer, use ask_coordinator once and end your turn.",
	])}`;
}

export function makeMissionAgents(input: {
	readonly agents: AgentConnections;
	readonly layout: HostLayout;
	readonly self: string;
	readonly home: ReturnType<typeof makeAgentHomeOps>;
	readonly peers: (project: string) => Effect.Effect<readonly string[], HostCallError>;
	readonly ask: (
		project: string,
		host: string,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
}) {
	const { agents, home, self } = input;
	const refreshed = new Map<string, number>();
	const starting = Semaphore.makeUnsafe(1);

	const offered = agents
		.list()
		.pipe(Effect.map((found) => ({ connections: found.map((entry) => entry.connection) })));

	const offersOf = (
		project: string,
		host: string,
	): Effect.Effect<Record<string, unknown>, HostCallError> =>
		host === self ? offered : input.ask(project, host);

	const refresh = (project: string) =>
		Effect.gen(function* () {
			refreshed.set(project, yield* Clock.currentTimeMillis);
			yield* Effect.forEach(
				[self, ...(yield* input.peers(project))],
				(host) =>
					offersOf(project, host).pipe(
						Effect.flatMap((reply) => Schema.decodeUnknownEffect(Connections)(reply)),
						Effect.flatMap(({ connections }) =>
							home.recordAgents(
								project,
								host,
								connections.filter((connection) => connection.hostId === host),
							),
						),
						Effect.ignore,
					),
				{ concurrency: 4 },
			);
		});

	const look = (project: string, now: number) =>
		Effect.gen(function* () {
			if (now - (refreshed.get(project) ?? Number.NEGATIVE_INFINITY) < REFRESH_MS) return;
			if (yield* home.agentsAwaited(project)) yield* refresh(project);
		});

	// invariant(mission-control-11): a worker that cannot start keeps its place and its reason. Nothing is launched twice, moved to another account or quietly dropped.
	const launch = (
		project: string,
		delivery: MissionDelivery,
		send: Effect.Effect<Record<string, unknown>, HostCallError>,
	) =>
		Effect.gen(function* () {
			const hold = yield* home.launchHold(project, delivery);
			if (hold) {
				yield* home.holdLaunch(project, delivery, hold);
				return { accepted: false };
			}
			const sent = yield* send.pipe(Effect.result);
			if (sent._tag === "Failure") {
				if (sent.failure.code === "unavailable" && delivery.hostId !== self)
					yield* home.holdLaunch(project, delivery, "offline");
				return yield* sent.failure;
			}
			const reply = yield* Schema.decodeUnknownEffect(Reply)(sent.success).pipe(
				Effect.mapError(missionInvalid),
			);
			if (reply.hold) {
				if (reply.hold === "approve") yield* refresh(project);
				yield* home.holdLaunch(project, delivery, reply.hold);
			} else if (reply.accepted) yield* home.releaseLaunch(project, delivery);
			return sent.success;
		});

	// invariant(mission-control-11): launches are admitted one at a time, so workers that arrive together cannot all take the last free place.
	const start = <A>(
		contract: WorkerContract,
		threadId: string,
		spawn: (outside: NonNullable<HostSpawnRequest["outside"]>) => Effect.Effect<A, HostCallError>,
	) =>
		starting.withPermit(
			Effect.gen(function* () {
				const { agent } = contract;
				if (!agent) return yield* missionInvalid();
				const admitted = yield* agents.admit(agent);
				if (admitted.hold) return { accepted: false, hold: admitted.hold };
				const scratch = agentWorkspace(input.layout, threadId);
				yield* Effect.try({
					try: () =>
						ensurePrivateDirectorySync(scratch, {
							recursive: true,
							stopAt: dirname(input.layout.home),
						}),
					catch: () =>
						new HostCallError({
							code: "unavailable",
							message: "Hudson could not prepare a folder for this worker.",
						}),
				});
				yield* spawn({
					harness: agent.harness,
					externalBinary: admitted.agent.binary,
					agent: {
						model: agent.model,
						...(agent.effort ? { effort: agent.effort } : {}),
						directory: admitted.agent.directory,
						imported: admitted.agent.imported,
						scratch,
					},
				});
				return { accepted: true, model: agent.model };
			}),
		);

	return { offered, refresh, look, launch, start, forget: () => refreshed.clear() };
}
