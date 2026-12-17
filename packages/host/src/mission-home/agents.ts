import { holdLaunch, releaseLaunch, resumeLaunches } from "@hudson/project/mission-holds";
import {
	agentAllowed,
	allowAgent,
	changeStage,
	knownAgents,
	recordAgents,
	reopenStage,
	resettleStages,
	revokeAgent,
	type StageChange,
} from "@hudson/project/mission-plan";
import type { MissionDelivery } from "@hudson/project/mission-routing";
import type { AgentConnection, AgentHold } from "@hudson/protocol/agents";
import { WorkerContract } from "@hudson/protocol/executive";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { MissionHomeContext } from "./context.ts";
import { eventRefusal } from "./support.ts";

const Launch = Schema.Struct({ contract: WorkerContract });
const contractOf = (delivery: MissionDelivery) =>
	Schema.decodeUnknownSync(Launch)(delivery.payload).contract;

export function makeAgentHomeOps(ctx: MissionHomeContext) {
	const write = (project: string, f: (tx: SqliteSyncTx, now: number) => void) =>
		Clock.currentTimeMillis.pipe(
			Effect.flatMap((now) => ctx.boundWrite(project, (tx) => f(tx, now))),
		);
	const resumed = new Set<string>();
	return {
		resumeLaunches: (project: string) =>
			resumed.has(project)
				? Effect.void
				: write(project, resumeLaunches).pipe(
						Effect.tap(() => Effect.sync(() => resumed.add(project))),
					),
		recordAgents: (project: string, hostId: string, connections: readonly AgentConnection[]) =>
			write(project, (tx, now) => recordAgents(tx, project, hostId, connections, now)),
		launchHold: (project: string, delivery: MissionDelivery) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					ctx.boundRead(project, (tx): AgentHold | undefined => {
						const { agent, waiting } = contractOf(delivery);
						if (waiting || !agent) return waiting;
						return agentAllowed(tx, { hostId: delivery.hostId, ...agent }, delivery.missionId, now)
							? undefined
							: "approve";
					}),
				),
			),
		holdLaunch: (project: string, delivery: MissionDelivery, code: AgentHold) =>
			write(project, (tx, now) => {
				holdLaunch(tx, delivery, code, now);
				if (code === "approve")
					reopenStage(
						tx,
						project,
						delivery.missionId,
						{ stage: contractOf(delivery).stage, threadId: delivery.threadId },
						now,
					);
			}),
		releaseLaunch: (project: string, delivery: MissionDelivery) =>
			write(project, (tx) => releaseLaunch(tx, delivery)),
		knownAgents: (project: string) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					ctx.boundRead(project, (tx) =>
						knownAgents(tx).map((connection) => ({
							connection,
							allowed: agentAllowed(tx, connection, "", now),
						})),
					),
				),
			),
		allowAgent: (
			project: string,
			agent: Parameters<typeof allowAgent>[1],
			allowed: boolean,
			actor: string,
		) =>
			write(project, (tx, now) => {
				if (allowed) allowAgent(tx, agent, "", actor, now);
				else revokeAgent(tx, agent, now);
				resettleStages(tx, project, now);
			}),
		changeStage: (project: string, change: StageChange, actor: string) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					ctx.boundWrite(project, (tx) => changeStage(tx, change, actor, now), eventRefusal),
				),
			),
		agentsAwaited: (project: string) =>
			ctx.boundRead(
				project,
				(tx) =>
					tx.get(
						"SELECT 1 FROM mission_plans p JOIN missions m ON m.id=p.mission_id AND m.current=1 WHERE m.state NOT IN ('settled','cancelled','superseded') AND EXISTS(SELECT 1 FROM json_each(p.stages_json) s WHERE json_extract(s.value,'$.hold') IS NOT NULL) LIMIT 1",
					) !== undefined,
			),
	};
}
