import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionPrincipal } from "@hudson/project/executive-grants";
import {
	openProjectHomeScoped,
	type ProjectGrantClaims,
	signProjectGrantToken,
} from "@hudson/project/home";
import { drainMissionOutbox, type MissionDelivery } from "@hudson/project/mission-routing";
import { derivedKey } from "@hudson/protocol/crypto";
import { MissionBriefingPacket, WorkerContract } from "@hudson/protocol/executive";
import {
	InvestigationAnswer,
	InvestigationDispatch,
	InvestigationLaunch,
	InvestigationPlan,
	InvestigationReports,
	InvestigationSettlement,
	InvestigationStart,
	InvestigationWake,
} from "@hudson/protocol/investigation";
import { mintUuidv7, ulidFromUuid } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const strict = { onExcessProperty: "error" } as const;
const id = Effect.map(mintUuidv7, ulidFromUuid);
const recipient = ["owner"];
const invalid = (operation: string) => new Error(`Investigation refused at ${operation}.`);
const Wake = Schema.Struct({
	barrierId: Schema.String,
	outcomes: Schema.Array(
		Schema.Struct({
			childThreadId: Schema.String,
			childRunId: Schema.String,
			outcome: Schema.Literals(["succeeded", "failed"]),
			summary: Schema.String,
		}),
	),
});

export const runWhiteboardMission = (
	input: unknown,
	exchange: (event: unknown) => Effect.Effect<unknown, Error>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const start = yield* Schema.decodeUnknownEffect(InvestigationStart)(input, strict);
			if (start.sources.includes("project") !== Boolean(start.project))
				return yield* Effect.fail(invalid("sources"));
			const scratch = yield* Effect.acquireRelease(
				Effect.sync(() => mkdtempSync(join(realpathSync(tmpdir()), "hudson-inquiry-"))),
				(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			);
			const key = randomBytes(32);
			const hostId = start.project?.hostId ?? `host_${derivedKey(key)}`;
			const projectId = start.project?.projectId ?? `proj_${yield* id}`;
			const ops = start.project?.opsThreadId ?? `thr_${yield* id}`;
			const missionId = yield* id;
			const mission = `thr_${missionId}`;
			const barrierId = yield* id;
			const deadlineMs = (yield* Clock.currentTimeMillis) + 90000;
			const ref = { missionId, generation: 1 };
			const barrier = { ...ref, barrierId, deadlineMs, parentTaskId: 1 };
			const home = yield* openProjectHomeScoped(join(scratch, "inquiry.sqlite"), {
				grantVerifyKey: key,
				expectedIssuer: hostId,
				grantAlgorithms: ["HS256"],
			});
			const db = home.connection;
			const apply = (
				seat: ProjectGrantClaims["seat"],
				threadId: string,
				op: string,
				args: Record<string, unknown>,
			) =>
				Effect.gen(function* () {
					const requestId = yield* mintUuidv7;
					const grant: ProjectGrantClaims = {
						issuer: hostId,
						actorId: threadId,
						seat,
						threadId,
						projectId,
						hostId,
						homeEpoch: 1,
						allowedOps: [op],
						audience: recipient,
						expiresAtMs: deadlineMs + 10000,
						actorPlacement: { hostId, epoch: 1 },
						...(seat === "mission" || seat === "ops"
							? {
									generation: 1,
									workspace: `threads/${threadId}/workspace`,
									seatId: seat === "ops" ? `ops:${projectId}` : `mission:${missionId}`,
								}
							: {}),
					};
					const grantToken = yield* Effect.tryPromise(() => signProjectGrantToken(grant, key));
					const result = yield* home.apply({
						grant,
						grantToken,
						requestId,
						op,
						args: op === "mission_member_result" ? { ...args, requestId } : args,
					});
					if (result.status !== "ok" || result.result.disposition === "obsolete")
						return yield* Effect.fail(invalid(op));
				});
			const revision = db.readQueryOnly(
				(tx) =>
					tx.get<{ revision: number }>(
						"SELECT revision FROM missions WHERE id=? AND current=1",
						missionId,
					)?.revision,
			);
			const deliver = (kind: MissionDelivery["kind"], count = 1) =>
				Effect.gen(function* () {
					const sent: MissionDelivery[] = [];
					yield* drainMissionOutbox(
						db,
						(packet) =>
							Effect.sync(() => {
								if (
									packet.missionId !== missionId ||
									packet.generation !== 1 ||
									packet.hostId !== hostId ||
									packet.epoch !== 1 ||
									packet.kind !== kind
								)
									return false;
								sent.push(packet);
								return true;
							}),
						hostId,
					);
					if (sent.length !== count) return yield* Effect.fail(invalid(kind));
					return sent;
				});
			yield* apply("owner", ops, "project_init", { name: "Whiteboard", goal: start.question });
			yield* db.writeImmediate((tx) => provisionPrincipal(tx, projectId, "ops", ops, recipient));
			yield* apply("ops", ops, "mission_dispatch", {
				missionId,
				missionThreadId: mission,
				opsThreadId: ops,
				causeKey: missionId,
				brief: start.question,
				targetHostId: hostId,
				audience: recipient,
			});
			let settled = false;
			const cancel = Effect.gen(function* () {
				if (!settled)
					yield* apply("ops", ops, "mission_cancel", { ...ref, revision: yield* revision });
			});
			return yield* Effect.gen(function* () {
				const [dispatch] = yield* deliver("dispatch");
				if (dispatch?.threadId !== mission) return yield* Effect.fail(invalid("dispatch"));
				const plan = yield* Schema.decodeUnknownEffect(InvestigationPlan)(
					yield* exchange(
						Schema.decodeUnknownSync(InvestigationDispatch)({
							phase: "dispatch",
							missionId,
							threadId: mission,
							brief: dispatch.payload.brief,
						}),
					),
					strict,
				);
				const workers = [];
				for (const { source, task } of plan.assignments) {
					if (!start.sources.includes(source) || !task.trim())
						return yield* Effect.fail(invalid("plan"));
					const threadId = `thr_${yield* id}`;
					const run = yield* id;
					yield* apply("mission", mission, "spawn_agent", {
						...barrier,
						contract: {
							childThreadId: threadId,
							childRunId: run,
							targetHostId: hostId,
							epoch: 1,
							role: "leaf",
							message: task,
							write_paths: [],
							remainingDepth: 0,
						},
					});
					workers.push({ threadId, source, task, run });
				}
				yield* apply("mission", mission, "await", {
					...barrier,
					mode: "wait_all",
					members: workers.map(({ threadId }) => threadId),
				});
				const launches = yield* deliver("launch", workers.length);
				for (const worker of workers) {
					const packet = launches.find((p) => p.threadId === worker.threadId);
					const contract = yield* Schema.decodeUnknownEffect(WorkerContract)(
						packet?.payload.contract,
					);
					if (
						contract.childThreadId !== worker.threadId ||
						contract.childRunId !== worker.run ||
						contract.message !== worker.task ||
						contract.write_paths.length ||
						contract.remainingDepth ||
						contract.role !== "leaf" ||
						contract.agent ||
						contract.standingSeat ||
						contract.read_domains?.length
					)
						return yield* Effect.fail(invalid("assignment"));
				}
				const { reports } = yield* Schema.decodeUnknownEffect(InvestigationReports)(
					yield* exchange(
						Schema.decodeUnknownSync(InvestigationLaunch)({ phase: "launch", workers }),
					),
					strict,
				);
				if (reports.length !== workers.length) return yield* Effect.fail(invalid("team"));
				for (const { threadId, run } of workers) {
					const report = reports.find((r) => r.threadId === threadId);
					if (!report) return yield* Effect.fail(invalid("report"));
					yield* apply("staff", threadId, "mission_member_result", {
						...ref,
						barrierId,
						childThreadId: threadId,
						childRunId: run,
						childEpoch: 1,
						summary: report.summary,
						outcome: report.outcome,
						evidenceDigest: report.evidenceDigest,
					});
				}
				const [wake] = yield* deliver("wake");
				if (wake?.threadId !== mission) return yield* Effect.fail(invalid("wake"));
				const result = yield* Schema.decodeUnknownEffect(Wake)(wake.payload);
				if (
					result.barrierId !== barrierId ||
					result.outcomes.length !== workers.length ||
					!workers.every((w) =>
						result.outcomes.some((r) => r.childThreadId === w.threadId && r.childRunId === w.run),
					)
				)
					return yield* Effect.fail(invalid("barrier"));
				const outcomes = result.outcomes.map(({ childThreadId: threadId, summary, outcome }) => ({
					threadId,
					summary,
					outcome,
				}));
				const { summary } = yield* Schema.decodeUnknownEffect(InvestigationAnswer)(
					yield* exchange(Schema.decodeUnknownSync(InvestigationWake)({ phase: "wake", outcomes })),
					strict,
				);
				const successes = outcomes.filter((r) => r.outcome === "succeeded").length;
				const outcome =
					successes === 0 ? "failed" : successes === workers.length ? "succeeded" : "partial";
				const packet = {
					outcome,
					outcome_summary: summary,
					metrics_delta: [],
					goal_progress: [],
					risks_and_stalls: [],
					decisions_needed: [],
					strategic_fact_candidates: [],
					artifact_refs: [],
				};
				yield* apply("mission", mission, "mission_prepare_settlement", { ...ref, packet });
				yield* apply("mission", mission, "mission_settle", {
					...ref,
					revision: yield* revision,
					packet: { ...ref, ...packet, audience: recipient },
				});
				const [notice] = yield* deliver("settlement");
				if (notice?.threadId !== ops) return yield* Effect.fail(invalid("settlement"));
				const stored = yield* db.readQueryOnly((tx) =>
					tx.get<{ payload_json: string }>(
						"SELECT payload_json FROM mission_settlements WHERE event_key=?",
						notice.key,
					),
				);
				if (!stored) return yield* Effect.fail(invalid("briefing"));
				const briefing = yield* Schema.decodeUnknownEffect(
					Schema.fromJsonString(MissionBriefingPacket),
				)(stored.payload_json);
				const receipts = workers.map(({ threadId, run }) => ({
					threadId,
					digest: briefing.member_outcomes?.find((r) => r.run === run)?.evidenceDigest,
				}));
				const answer = yield* Schema.decodeUnknownEffect(InvestigationSettlement)({
					phase: "settled",
					missionId: briefing.missionId,
					outcome: briefing.outcome,
					summary: briefing.outcome_summary,
					receipts,
				});
				settled = true;
				return answer;
			}).pipe(Effect.ensuring(cancel.pipe(Effect.ignore)));
		}),
	);
