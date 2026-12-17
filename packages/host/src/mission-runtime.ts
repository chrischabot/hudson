import { channel } from "node:diagnostics_channel";
import { join } from "node:path";
import { encodeUlidAt } from "@hudson/channels/profiles";
import type { CatalogueServiceApi } from "@hudson/inference/catalogue";
import { WorkDelivery, withOutboxDue } from "@hudson/project/bus";
import { RoomEventOffer } from "@hudson/project/executive-room";
import {
	InvestigatorReceipt,
	InvestigatorSlice,
	SharedPreference,
} from "@hudson/project/investigator";
import { MissionDelivery } from "@hudson/project/mission-routing";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	MissionCommand,
	MissionSettlementFields,
	PromptSourceBatch,
	WorkerContract,
} from "@hudson/protocol/executive";
import { ConnectorReceipt, type ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import { InspectorPage, LogPlacement } from "@hudson/protocol/frontstage";
import { ModelSelectionRequestSchema } from "@hudson/protocol/harness-models";
import {
	HostId,
	type InferenceProfileId,
	RequestId,
	StaffId,
	ThreadId,
} from "@hudson/protocol/ids";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import { readProcessIdentitySync } from "@hudson/store/fs";
import { HistoryReply, HistoryScope } from "@hudson/store/history";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { AgentConnections } from "./agent-connections.ts";
import type { OrchestrationBridgeService } from "./bridges.ts";
import { admitDeliverySync } from "./deliveries.ts";
import { HostCallError } from "./errors.ts";
import { makeRecordCalls, ReportSubmit, RoutesDeclare } from "./event-tools.ts";
import {
	ForgetBatch,
	readPlacedLog,
	readPlacedSource,
	receiveForgetBatch,
} from "./executive-history.ts";
import { makeHomeMaintenance } from "./home-maintenance.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import {
	makeMissionAgents,
	missionMessage,
	outsideBrief,
	workerMessage,
} from "./mission-agents.ts";
import { EXECUTIVE_TOOLS } from "./mission-home/constants.ts";
import { makeMissionHome } from "./mission-home.ts";
import { makeInvestigatorSlice } from "./mission-investigator.ts";
import { resolveWorkPin } from "./mission-model.ts";
import { makeMissionMoves } from "./mission-move.ts";
import { makeMissionNetwork } from "./mission-peer.ts";
import { missionPhase } from "./mission-phase.ts";
import {
	assignmentFenced,
	missionDenied as denied,
	type HostSpawnRequest,
	missionInvalid as invalid,
	type MissionBinding,
	makeMissionToolHandler,
	runnerBinding,
	staleRun,
	missionUnavailable as unavailable,
	upsertLaunchThinkingLevel,
} from "./mission-tools.ts";
import { askToFinish, timesUnfinished, UNFINISHED_LIMIT } from "./mission-unfinished.ts";
import type { MoveEdge } from "./move-parts.ts";
import type { HostSchedulerService } from "./scheduler.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";
import { admitWorkDelivery } from "./work-delivery.ts";

type Network = Effect.Success<ReturnType<typeof makeMissionNetwork>>;
type Action = Parameters<Network["send"]>[2];
const phase = channel("hudson.mission.phase");
const decode = <S extends Schema.Top & { DecodingServices: never }>(s: S, v: unknown) =>
	Schema.decodeUnknownEffect(s)(v).pipe(Effect.mapError(invalid));
const cause = (...parts: [number, string, ...string[]]) =>
	deriveUuidv7ForCause(...parts).pipe(Effect.mapError(invalid));
const gen = Schema.Int.check(Schema.isGreaterThan(0));
const placed = Schema.Struct({ thread: ThreadId, epoch: gen });
const runner = { ...placed.fields, instance: Schema.NonEmptyString };
const ExecutiveTool = Schema.Literals(EXECUTIVE_TOOLS);
const DreamContext = Schema.Struct({
	assignment: Schema.optionalKey(Schema.Struct({ pass: Schema.String, cursor: Schema.Int })),
	task: gen,
	token: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u)),
	phase: Schema.Literals(["begin", "append", "seal"]),
	readEpoch: Schema.Int,
	spans: PromptSourceBatch,
});
const Publication = Schema.Struct({
	partial: Schema.optionalKey(Schema.Boolean),
	token: Schema.NonEmptyString,
	readEpoch: Schema.Int,
	activatedMs: Schema.Int,
	release: Schema.Boolean,
});
const ScopedTool = Schema.Struct({
	tool: ExecutiveTool,
	principalGeneration: gen,
	args: Schema.Record(Schema.String, Schema.Unknown),
	callId: Schema.NonEmptyString,
	taskCreatedMs: gen,
	taskId: gen,
});
const PrincipalRole = Schema.Literals([
	"ordinary",
	"unregistered",
	"staff",
	"assigned_staff",
	"leaf",
	"reviewer",
	"chief",
	"manager",
	"ops",
	"mission",
	"dream",
	"quarantined_reader",
]);
const receiptSql = "INSERT INTO host_mission_receipts VALUES(?,?,?,?,?,?)";
const activeSql = "SELECT 1 FROM host_mission_assignments WHERE thread_id=? AND active=1";
const heldSql = "SELECT 1 FROM host_mission_receipts WHERE event_key=? AND digest=? AND epoch=?";
const HOME_IDLE_FALLBACK_MS = 60_000;
interface Terminal {
	request_id: string;
	thread_id: string;
	project_id: string;
	home_host_id: string;
	epoch: number;
	mission_id: string;
	generation: number;
	role: string;
	outcome: string;
	summary: string;
	evidence_digest: string;
	command_json: string | null;
}
export function makeHostMissions(
	layout: HostLayout,
	identity: HostIdentityRecord,
	version: string,
	store: HostStoreWorkerService,
	catalogue: CatalogueServiceApi,
	orchestration: OrchestrationBridgeService,
	agents: AgentConnections,
	unload: (thread: string) => Effect.Effect<void, HostCallError>,
	fence: (thread: string, writer: number) => Effect.Effect<void, HostCallError>,
	provisionStaff: (
		scope: string,
		seat: string,
		thread: string,
		profile: string,
	) => Effect.Effect<void, HostCallError>,
	connectors?: ExecutiveConnectors,
	hooks?: {
		readonly onDeliveryWake?: () => void;
		readonly onMissionWake?: () => void;
		readonly onMoveWake?: () => void;
		readonly scheduler?: HostSchedulerService;
		readonly edge?: () => MoveEdge | undefined;
	},
) {
	return Effect.gen(function* () {
		let network: Network;
		const self = identity.hostId;
		const read = <A>(fn: (tx: SqliteReadSyncTx) => A) =>
			store.read(fn).pipe(Effect.mapError(unavailable));
		const write = <A>(fn: (tx: SqliteSyncTx, now: number) => A) =>
			store.write(fn).pipe(Effect.mapError(unavailable));
		const toHome = (project: string, action: Action, body: Record<string, unknown>) =>
			network
				.lookup(project)
				.pipe(Effect.flatMap((cfg) => network.send(project, cfg.homeHostId, action, body)));
		const viaHome = <A>(
			project: string,
			action: Action,
			body: Record<string, unknown>,
			local: () => Effect.Effect<A, HostCallError>,
		) =>
			store.getKv(`mission_network:${project}`).pipe(
				Effect.mapError(unavailable),
				Effect.flatMap(
					(cfg): Effect.Effect<A | Record<string, unknown>, HostCallError> =>
						cfg ? toHome(project, action, body) : local(),
				),
			);
		const publicationKey = (instance: string, token: string) =>
			`prompt-publication:${instance}:${token}`;
		const localPublicationAlive = (pid: number, instance: string, token: string) =>
			read((tx) => {
				const row = tx.get<{ boot_id: string; process_start: string }>(
					"SELECT json_extract(value_json,'$.boot_id') AS boot_id,json_extract(value_json,'$.process_start') AS process_start FROM kv WHERE key=?",
					publicationKey(instance, token),
				);
				if (!row) return false;
				try {
					process.kill(pid, 0);
					const actual = readProcessIdentitySync(pid);
					return actual.bootId === row.boot_id && actual.processStart === row.process_start;
				} catch (e) {
					return (e as NodeJS.ErrnoException).code !== "ESRCH";
				}
			});
		const home = yield* makeMissionHome(
			layout.home,
			identity,
			store,
			{
				remote: (scope, homeEpoch) =>
					network
						.send(scope.scope, scope.hostId, "source-read", { scope, homeEpoch })
						.pipe(Effect.flatMap((reply) => decode(HistoryReply, reply.hits))),
				publicationAlive: (scope, host, pid, instance, token) =>
					host === self
						? localPublicationAlive(pid, instance, token)
						: network
								.send(scope, host, "publication-alive", { pid, instance, token })
								.pipe(Effect.flatMap((reply) => decode(Schema.Boolean, reply.alive))),
				locateSeat: (scope, thread) =>
					Effect.gen(function* () {
						const cfg = yield* network.lookup(scope);
						for (const host of [self, ...cfg.peers.map((p) => p.hostId)]) {
							const reply = yield* network.send(scope, host, "principal-location", { thread });
							if (reply.absent !== true)
								return yield* decode(
									Schema.Struct({ hostId: Schema.String, epoch: gen, writer: Schema.Int }),
									reply,
								);
						}
						return undefined;
					}),
				fenceSeat: (scope, thread, host, seat, generation, epoch, writer, revoke = false) =>
					network
						.send(scope, host, writer === null ? "principal-reserve" : "principal-fence", {
							thread,
							seat,
							generation,
							epoch,
							writer,
							revoke,
						})
						.pipe(Effect.asVoid),
				confirmRemotePayment: (scope, host, homeEpoch, receipt) =>
					network
						.send(scope, host, "payment-settle", { homeEpoch, receipt })
						.pipe(
							Effect.map(
								(r) => r.settled === true && r.digest === sha256Hex(canonicalJson(receipt)),
							),
						),
				readLog: (placement, homeEpoch) =>
					placement.host === self
						? readPlacedLog(store, placement)
						: network
								.send(placement.scope, placement.host, "owner-log", { placement, homeEpoch })
								.pipe(Effect.flatMap((res) => decode(InspectorPage, res.page))),
				checkpoint: (scope, db, request, begin): Effect.Effect<void, HostCallError> =>
					maintenance.checkpoint(scope, db, request, begin),
				refreshAgents: (scope) => missionAgents.refresh(scope),
				provisionStaff: (scope, seat, thread) =>
					network
						.lookup(scope)
						.pipe(Effect.flatMap((cfg) => provisionStaff(scope, seat, thread, cfg.profileId))),
				readPreferences: (scope, host, account) =>
					network
						.send(scope, host, "project-preferences", { account })
						.pipe(Effect.flatMap((r) => decode(Schema.Array(SharedPreference), r.preferences))),
			},
			connectors,
		);
		const missionAgents = makeMissionAgents({
			agents,
			layout,
			self,
			home,
			peers: (project) =>
				network.lookup(project).pipe(Effect.map((cfg) => cfg.peers.map((peer) => peer.hostId))),
			ask: (project, host) => network.send(project, host, "agents", {}),
		});
		const maintenance = makeHomeMaintenance(
			store,
			layout.exportsDir,
			identity,
			() => network,
			home.maintenanceConnection,
			home.invalidateConnection,
			hooks?.scheduler,
		);
		const moves = makeMissionMoves(
			store,
			layout,
			identity,
			version,
			() => network,
			catalogue,
			unload,
			home.maintenanceConnection,
			hooks,
		);
		yield* moves.rearmDeadlines();
		yield* maintenance.rearmHomeMoves();
		const records = makeRecordCalls({ missionHome: home, hostId: self });
		const service = (id: string) => ({ type: "service", id });
		const admitWork = admitWorkDelivery(self, write, () => hooks?.onDeliveryWake?.());
		const abortFence = (project: string, source: string, d: MissionDelivery) =>
			write((tx, now) => {
				if (tx.get(heldSql, d.key, d.digest, d.epoch)) return false;
				const obsolete = d.payload.obsoleteGeneration;
				const generation = typeof obsolete === "number" ? obsolete : d.generation;
				const run =
					typeof d.payload.childRunId === "string" && obsolete === undefined
						? d.payload.childRunId
						: null;
				if (run)
					tx.run(
						"INSERT OR IGNORE INTO host_mission_run_fences VALUES(?,?,?,?,?)",
						project,
						d.missionId,
						d.threadId,
						generation,
						run,
					);
				else
					tx.run(
						"INSERT INTO host_mission_fences VALUES(?,?,?,?) ON CONFLICT(project_id,mission_id,thread_id) DO UPDATE SET generation=max(generation,excluded.generation)",
						project,
						d.missionId,
						d.threadId,
						generation,
					);
				const place = tx.get<{ lifecycle: string }>(
					"SELECT lifecycle FROM threads WHERE thread_id=? AND host_id=? AND placement_state='here' AND placement_epoch=?",
					d.threadId,
					self,
					d.epoch,
				);
				const affected = tx.run(
					"UPDATE host_mission_assignments SET active=0 WHERE thread_id=? AND project_id=? AND mission_id=? AND generation<=? AND active=1 AND (? IS NULL OR run_id=?)",
					d.threadId,
					project,
					d.missionId,
					generation,
					run,
					run,
				).changes;
				let woke = false;
				if (place && affected && !tx.get(activeSql, d.threadId)) {
					if (place.lifecycle === "creating") {
						tx.run(
							"UPDATE deliveries SET state='withdrawn',updated_ms=? WHERE delivery_id=(SELECT delivery_id FROM host_spawn_reservations WHERE thread_id=? AND state='reserved') AND state='held'",
							now,
							d.threadId,
						);
						tx.run(
							"DELETE FROM host_spawn_reservations WHERE thread_id=? AND state='reserved'",
							d.threadId,
						);
						tx.run(
							"UPDATE threads SET lifecycle='archived',updated_ms=? WHERE thread_id=?",
							now,
							d.threadId,
						);
					} else {
						admitDeliverySync(
							tx,
							{
								threadId: d.threadId,
								placementEpoch: d.epoch,
								requestId: d.key,
								kind: "abort",
								sender: service(source),
								payload: { by: service(source), queue: "withdraw" },
							},
							now,
						);
						woke = true;
					}
				}
				tx.run(receiptSql, d.key, d.digest, d.threadId, d.generation, d.epoch, now);
				return woke;
			}).pipe(
				Effect.tap((woke) =>
					Effect.sync(() => {
						if (woke) hooks?.onDeliveryWake?.();
					}),
				),
				Effect.asVoid,
			);
		const spawn = (
			project: string,
			source: string,
			profileId: InferenceProfileId,
			d: MissionDelivery,
			receiptDigest: string,
		) =>
			Effect.gen(function* () {
				const c =
					d.kind === "launch"
						? (yield* decode(
								Schema.Struct({ contract: Schema.Record(Schema.String, Schema.Json) }),
								d.payload,
							)).contract
						: d.payload;
				const dispatch = d.kind === "dispatch";
				const role = dispatch ? "mission" : String(c.role);
				const parent = dispatch ? String(c.opsThreadId) : String(d.payload.parentThreadId);
				const contract = dispatch ? undefined : yield* decode(WorkerContract, c);
				const message = contract ? workerMessage(contract) : String(missionMessage(c));
				if (
					contract &&
					(contract.targetHostId !== self ||
						contract.childThreadId !== d.threadId ||
						contract.epoch !== d.epoch ||
						(contract.role !== "staff" && contract.remainingDepth !== 0))
				)
					return yield* denied();
				const spawnThread = (
					request: Pick<HostSpawnRequest, "initialPrompt" | "model" | "outside" | "thinkingLevel">,
				) =>
					orchestration
						.spawnThread({
							threadId: d.threadId,
							accountId: project,
							...(project.startsWith("acct_") ? {} : { projectId: project }),
							title: message.slice(0, 80),
							hostId: self,
							directoryPath: join(layout.threadsDir, d.threadId),
							parentThreadId: parent,
							profileId,
							role,
							binding: {
								projectId: project,
								homeHostId: source,
								missionId: d.missionId,
								generation: d.generation,
								role,
								barrierId: d.payload.barrierId ?? null,
								runId: c.childRunId ?? null,
								contract: c,
								eventKey: d.key,
								epoch: d.epoch,
								digest: d.digest,
							},
							...request,
						})
						.pipe(Effect.ensuring(missionPhase("after:spawn-attempt", d.key)));
				if (contract?.agent) {
					const { effort, model } = contract.agent;
					if (contract.role !== "leaf" && contract.role !== "reviewer") return yield* denied();
					return yield* missionAgents.start(contract, d.threadId, (outside) =>
						spawnThread({
							initialPrompt: outsideBrief(contract),
							model,
							outside,
							...(effort ? { thinkingLevel: effort } : {}),
						}),
					);
				}
				const resolution = yield* resolveWorkPin(catalogue, store, project, {
					...(yield* decode(ModelSelectionRequestSchema, c)),
					threadId: d.threadId,
					profileId,
					release: version,
					cacheLineage: d.threadId,
				}).pipe(Effect.result);
				if (resolution._tag === "Failure") {
					const failure = resolution.failure;
					if (failure._tag === "InferenceFailure" && failure.code === "model_not_found")
						return { accepted: false, refusal: "model_not_found" };
					return yield* unavailable(failure);
				}
				const { modelSlug: model, reasoningEffort: thinkingLevel } = resolution.success;
				if (contract) {
					const seat = contract.standingSeat;
					if (seat) {
						yield* missionPhase("before:standing-launch", d.key);
						yield* unload(d.threadId);
						yield* write((tx, now) => {
							if (tx.get(heldSql, d.key, receiptDigest, d.epoch)) return false;
							if (
								!tx.get(
									"SELECT 1 FROM threads WHERE thread_id=? AND project_id=? AND staff_id=? AND host_id=? AND placement_epoch=? AND placement_state='here' AND lifecycle IN ('live','active','parked') AND harness='native'",
									seat.threadId,
									project,
									seat.id,
									seat.hostId,
									seat.epoch,
								) ||
								assignmentFenced(
									tx,
									project,
									d.missionId,
									d.threadId,
									d.generation,
									contract.childRunId,
								)
							)
								throw denied();
							tx.run("UPDATE host_mission_assignments SET active=0 WHERE thread_id=?", d.threadId);
							tx.run(
								"INSERT INTO host_mission_assignments(thread_id,mission_id,generation,project_id,home_host_id,role,barrier_id,run_id,contract_json) VALUES(?,?,?,?,?,'staff',?,?,?) ON CONFLICT(thread_id,mission_id,generation) DO UPDATE SET active=1,barrier_id=excluded.barrier_id,run_id=excluded.run_id,contract_json=excluded.contract_json",
								d.threadId,
								d.missionId,
								d.generation,
								project,
								source,
								String(d.payload.barrierId),
								contract.childRunId,
								canonicalJson(contract),
							);
							tx.run(
								"UPDATE threads SET model_id=?,updated_ms=? WHERE thread_id=?",
								model,
								now,
								d.threadId,
							);
							upsertLaunchThinkingLevel(tx, d.threadId, profileId, thinkingLevel, now);
							admitDeliverySync(
								tx,
								{
									threadId: d.threadId,
									placementEpoch: d.epoch,
									requestId: d.key,
									kind: "message",
									sender: { type: "thread", id: parent },
									payload: {
										content: [{ type: "text", text: message }],
										data: {
											missionId: d.missionId,
											generation: d.generation,
											kind: "launch",
											runId: contract.childRunId,
										},
									},
								},
								now,
							);
							tx.run(receiptSql, d.key, receiptDigest, d.threadId, d.generation, d.epoch, now);
							return true;
						}).pipe(
							Effect.tap((woke) =>
								Effect.sync(() => {
									if (woke) hooks?.onDeliveryWake?.();
								}),
							),
						);
						return { accepted: true, model };
					}
				}
				yield* spawnThread({ initialPrompt: message, model, thinkingLevel });
				return { accepted: true, model };
			});
		const admitMessage = (project: string, source: string, d: MissionDelivery) =>
			write((tx, now) => {
				if (
					!tx.get(
						"SELECT 1 FROM threads WHERE thread_id=? AND host_id=? AND placement_epoch=? AND placement_state='here'",
						d.threadId,
						self,
						d.epoch,
					)
				)
					throw denied();
				const prior = tx.get<{ digest: string; epoch: number }>(
					"SELECT digest,epoch FROM host_mission_receipts WHERE event_key=?",
					d.key,
				);
				if (prior) {
					if (prior.digest !== d.digest || prior.epoch !== d.epoch) throw denied();
					return { accepted: true };
				}
				if (d.kind === "dispatch") {
					if (assignmentFenced(tx, project, d.missionId, d.threadId, d.generation)) throw denied();
					tx.run(
						"UPDATE host_mission_assignments SET active=0 WHERE thread_id=? AND mission_id=? AND generation<=?",
						d.threadId,
						d.missionId,
						d.generation - 1,
					);
					tx.run(
						"INSERT INTO host_mission_assignments(thread_id,mission_id,generation,project_id,home_host_id,role,contract_json) VALUES(?,?,?,?,?,'mission',?)",
						d.threadId,
						d.missionId,
						d.generation,
						project,
						source,
						canonicalJson(d.payload),
					);
				}
				if (d.kind === "wake" && typeof d.payload.barrierId === "string")
					tx.run(
						"UPDATE host_mission_barriers SET sealed=2 WHERE barrier_id=? AND thread_id=? AND generation=?",
						d.payload.barrierId,
						d.threadId,
						d.generation,
					);
				const { barrierId, toParent, parentTaskId, whenBusy } = d.payload;
				const base = { threadId: d.threadId, placementEpoch: d.epoch, sender: service(source) };
				if (d.kind === "dispatch" && d.generation > 1)
					admitDeliverySync(
						tx,
						{
							...base,
							requestId: `${d.key}:supersede`,
							kind: "abort",
							payload: { by: service(source), queue: "withdraw" },
							priority: 1,
						},
						now,
					);
				admitDeliverySync(
					tx,
					{
						...base,
						requestId: d.key,
						kind: d.kind === "wake" ? "wake" : "message",
						payload: {
							...(whenBusy ? { whenBusy } : {}),
							content: [
								{
									type: "text",
									text: missionMessage(d.payload) ?? canonicalJson(d.payload),
								},
							],
							data: {
								missionId: d.missionId,
								generation: d.generation,
								kind: d.kind,
								...(barrierId ? { barrierId } : {}),
								...(toParent === true ? { toParent: true } : {}),
								...(parentTaskId ? { parentTaskId } : {}),
							},
						},
					},
					now,
				);
				tx.run(receiptSql, d.key, d.digest, d.threadId, d.generation, d.epoch, now);
				return { accepted: true };
			}).pipe(Effect.tap(() => Effect.sync(() => hooks?.onDeliveryWake?.())));
		const applyDelivery = (project: string, source: string, d: MissionDelivery) =>
			Effect.gen(function* () {
				let cfg = yield* network.lookup(project);
				if (cfg.homeHostId !== source) {
					const prior = cfg.homeHostId;
					const route = yield* network.send(project, prior, "home-route", {});
					yield* network.adopt(project, prior, route.current);
					cfg = yield* network.lookup(project);
				}
				if (
					cfg.homeHostId !== source ||
					d.hostId !== self ||
					d.digest !== sha256Hex(canonicalJson(d.payload))
				)
					return yield* denied();
				const receiptDigest =
					d.kind === "launch" && typeof d.payload.reservationDigest === "string"
						? d.payload.reservationDigest
						: d.digest;
				const existing = yield* read((tx) =>
					tx.get<{ digest: string; epoch: number; pending: string | null }>(
						"SELECT r.digest,r.epoch, CASE WHEN s.state='reserved' THEN s.request_json END AS pending FROM host_mission_receipts r LEFT JOIN host_spawn_reservations s USING(thread_id) WHERE r.event_key=?",
						d.key,
					),
				);
				if (
					existing &&
					(existing.epoch !== d.epoch ||
						(existing.digest !== receiptDigest && d.kind !== "settlement"))
				)
					return yield* denied();
				if (existing) {
					if (existing.pending) yield* orchestration.spawnThread(JSON.parse(existing.pending));
					return { accepted: true };
				}
				if (d.kind === "abort") {
					yield* abortFence(project, source, d);
					phase.publish({ stage: "after:abort-fence", requestId: d.key });
					return { accepted: true };
				}
				if (
					d.kind === "launch" ||
					(d.kind === "dispatch" &&
						!(yield* read((tx) => !!tx.get("SELECT 1 FROM threads WHERE thread_id=?", d.threadId))))
				)
					return yield* spawn(project, source, cfg.profileId, d, receiptDigest);
				return yield* admitMessage(project, source, d);
			});
		const investigatorSlice = makeInvestigatorSlice({
			catalogue,
			hooks,
			read,
			unload,
			version,
			write,
		});
		const position = (tx: Pick<SqliteReadSyncTx, "get">, thread: string) =>
			tx.get<{
				scope: string;
				hostId: string;
				epoch: number;
				writer: number;
				state: string;
				harness: string;
			}>(
				"SELECT harness,coalesce(project_id,account_id) AS scope,host_id AS hostId,placement_epoch AS epoch,writer_epoch AS writer,placement_state AS state FROM threads WHERE thread_id=?",
				thread,
			);
		const principalFence = (
			project: string,
			action: "principal-fence" | "principal-reserve",
			thread: string,
			body: Record<string, unknown>,
		) =>
			Effect.gen(function* () {
				const { seat, generation, epoch, writer, revoke } = yield* decode(
					Schema.Struct({
						seat: Schema.NonEmptyString,
						generation: gen,
						epoch: gen,
						writer: Schema.NullOr(Schema.Int),
						revoke: Schema.optionalKey(Schema.Boolean),
					}),
					body,
				);
				const marker = canonicalJson({ project, seat, generation, epoch, writer });
				yield* write((tx, now) => {
					const row = position(tx, thread);
					const key = `executive_fence:${thread}`;
					const prior = tx.get<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key=?",
						key,
					)?.value_json;
					if (prior && prior !== marker) {
						const saved = JSON.parse(prior);
						if (saved.project === project && saved.seat === seat && saved.generation >= generation)
							throw denied();
					}
					if (
						action === "principal-reserve"
							? writer !== null || !!row
							: !row ||
								writer === null ||
								row.scope !== project ||
								row.hostId !== self ||
								row.state !== "here" ||
								(!revoke && row.harness !== "native") ||
								row.epoch !== epoch ||
								(row.writer !== writer && !(prior === marker && row.writer > writer))
					)
						throw denied();
					if (prior !== marker)
						tx.run(
							"INSERT INTO kv VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=kv.revision+1,updated_ms=excluded.updated_ms",
							key,
							marker,
							now,
						);
				});
				if (writer !== null && !revoke) yield* fence(thread, writer);
				return { fenced: true };
			});
		network = yield* makeMissionNetwork(
			store,
			identity,
			layout.home,
			(project, source, action, body): Effect.Effect<Record<string, unknown>, HostCallError> =>
				Effect.gen(function* () {
					const config = yield* network.lookup(project);
					const fromHome = source === config.homeHostId;
					const verifySourceHome = (epoch: number) =>
						Effect.gen(function* () {
							let known = config;
							while ((known.homeEpoch ?? 1) < epoch) {
								const authority = known.homeHostId;
								const hint =
									authority === self
										? yield* home.homeRoute(project)
										: (yield* network.send(project, authority, "home-route", {})).current;
								yield* network.adopt(project, authority, hint);
								const next = yield* network.lookup(project);
								if ((next.homeEpoch ?? 1) <= (known.homeEpoch ?? 1)) return false;
								known = next;
							}
							return known.homeHostId === source && (known.homeEpoch ?? 1) === epoch;
						});
					switch (action) {
						case "investigator-receipt": {
							const outcome = yield* home.investigatorReceipt(
								project,
								source,
								yield* decode(InvestigatorReceipt, body),
								yield* Clock.currentTimeMillis,
							);
							wakeHome(project);
							return outcome;
						}
						case "investigator-slice": {
							const q = yield* decode(InvestigatorSlice, body);
							if (!fromHome || q.host !== self) return yield* denied();
							return yield* investigatorSlice(project, config.profileId, q);
						}
						case "agents":
							if (!fromHome) return yield* denied();
							return yield* missionAgents.offered;
						case "publication-alive": {
							if (!fromHome) return yield* denied();
							const q = yield* decode(
								Schema.Struct({
									pid: gen,
									instance: Schema.NonEmptyString,
									token: Schema.NonEmptyString,
								}),
								body,
							);
							return { alive: yield* localPublicationAlive(q.pid, q.instance, q.token) };
						}
						case "principal-location":
						case "principal-fence":
						case "principal-reserve": {
							if (!fromHome) return yield* denied();
							const { thread } = yield* decode(Schema.Struct({ thread: ThreadId }), body);
							if (action !== "principal-location")
								return yield* principalFence(project, action, thread, body);
							const row = yield* read((tx) => position(tx, thread));
							if (!row || row.state === "moved") return { absent: true };
							if (row.scope !== project || row.hostId !== self || row.state !== "here")
								return yield* denied();
							return { hostId: row.hostId, epoch: row.epoch, writer: row.writer };
						}
						case "payment-settle": {
							const packet = yield* decode(
								Schema.Struct({ homeEpoch: gen, receipt: ConnectorReceipt }),
								body,
							);
							if (!(yield* verifySourceHome(packet.homeEpoch))) return yield* denied();
							const settled = yield* home.confirmPayment(project, packet.receipt);
							wakeHome(project);
							return {
								settled,
								digest: sha256Hex(canonicalJson(packet.receipt)),
							};
						}
						case "source-forget": {
							const packet = yield* decode(
								Schema.Struct({ rows: ForgetBatch, homeEpoch: gen }),
								body,
							);
							if (!(yield* verifySourceHome(packet.homeEpoch))) return yield* denied();
							const ack = yield* receiveForgetBatch(store, project, packet.rows);
							yield* missionPhase("after:source-forget", ack.digest);
							return ack;
						}
						case "worker-observation": {
							const q = yield* decode(
								Schema.Struct({ thread: ThreadId, epoch: gen, run: Schema.String }),
								body,
							);
							if (!fromHome) return yield* denied();
							const row = yield* read((tx) =>
								tx.get<{ running: number; lastProgress: number }>(
									"SELECT (r.state='connected') AS running,max(coalesce((SELECT updated_ms FROM kv WHERE key='mission-progress:'||a.thread_id||':'||coalesce(a.run_id,a.mission_id) AND json_extract(value_json,'$.generation')=a.generation),0),coalesce((SELECT max(settled_ms) FROM deliveries d WHERE d.thread_id=t.thread_id AND json_extract(d.payload_json,'$.data.kind') IN ('launch','dispatch') AND json_extract(d.payload_json,'$.data.missionId')=a.mission_id AND json_extract(d.payload_json,'$.data.generation')=a.generation AND json_extract(d.payload_json,'$.data.runId') IS a.run_id),0)) AS lastProgress FROM threads t LEFT JOIN runners r ON t.thread_id=r.thread_id AND t.writer_epoch=r.writer_epoch JOIN host_mission_assignments a ON a.thread_id=t.thread_id WHERE t.thread_id=? AND t.placement_epoch=? AND t.placement_state='here' AND a.project_id=? AND coalesce(a.run_id,a.mission_id)=? AND a.active=1",
									q.thread,
									q.epoch,
									project,
									q.run,
								),
							);
							if (!row) return yield* denied();
							return { running: !!row.running, lastProgress: row.lastProgress };
						}
						case "owner-log": {
							const packet = yield* decode(
								Schema.Struct({ homeEpoch: gen, placement: LogPlacement }),
								body,
							);
							if (
								packet.placement.scope !== project ||
								packet.placement.host !== self ||
								!(yield* verifySourceHome(packet.homeEpoch))
							)
								return yield* denied();
							return { page: yield* readPlacedLog(store, packet.placement) };
						}
						case "project-preferences": {
							const { account } = yield* decode(Schema.Struct({ account: Schema.String }), body);
							if (
								!account.startsWith("acct_") ||
								(yield* network.lookup(account)).homeHostId !== source
							)
								return yield* denied();
							return { preferences: yield* home.projectPreferences(project, account) };
						}
						case "source-read": {
							const packet = yield* decode(
								Schema.Struct({ scope: HistoryScope, homeEpoch: gen }),
								body,
							);
							if (
								!(yield* verifySourceHome(packet.homeEpoch)) ||
								packet.scope.scope !== project ||
								packet.scope.hostId !== self
							)
								return yield* denied();
							return { hits: yield* readPlacedSource(store, packet.scope) };
						}
						case "deliver":
							return yield* applyDelivery(project, source, yield* decode(MissionDelivery, body));
						case "work-deliver":
							if (!fromHome) return yield* denied();
							return yield* admitWork(source, yield* decode(WorkDelivery, body));
					}
					if (action.startsWith("home-move-") || action.startsWith("home-checkpoint-"))
						return yield* maintenance.handle(project, source, action, body);
					if (action.startsWith("move-")) return yield* moves.handle(project, source, action, body);
					const route = yield* home.homeRoute(project);
					if (action === "home-route") return { current: route };
					if ((config.homeEpoch ?? 1) > 1 && (!route || route.homeEpoch < (config.homeEpoch ?? 1)))
						return yield* new HostCallError({
							code: "unavailable",
							message: "Waiting for the adopted Home.",
						});
					if (route && route.homeHostId !== self)
						return { status: "refused", code: "wrong_home", current: route };
					if (config.homeHostId !== self) {
						if (route?.homeHostId !== self || route.homeEpoch <= (config.homeEpoch ?? 1))
							return yield* denied();
						yield* network.adopt(project, config.homeHostId, route);
					}
					switch (action) {
						case "room-offer":
							return yield* home.roomOffer(
								project,
								source,
								yield* decode(RoomEventOffer, body),
								source === self
									? identity.signingPublicJwk
									: config.peers.find((p) => p.hostId === source)?.publicKey,
								yield* Clock.currentTimeMillis,
							);
						case "run-observed": {
							const q = yield* decode(
								Schema.Struct({
									threadId: ThreadId,
									runId: Schema.NonEmptyString,
									phase: Schema.Literals(["started", "ended"]),
									workItemId: Schema.optionalKey(Schema.NonEmptyString),
									grantToken: Schema.optionalKey(Schema.NonEmptyString),
									usedByTriggerAndModel: Schema.Array(
										Schema.Struct({
											trigger: Schema.NonEmptyString,
											model: Schema.NonEmptyString,
											credits: Schema.NullOr(Schema.Finite),
											requests: Schema.Int,
											failedRequests: Schema.Int,
											inputTokens: Schema.Int,
											cachedInputTokens: Schema.Int,
											outputTokens: Schema.Int,
										}),
									),
									committedSpend: Schema.optionalKey(
										Schema.Array(
											Schema.Struct({
												currency: Schema.NonEmptyString,
												minor: Schema.Int,
											}),
										),
									),
								}),
								body,
							);
							const observed = yield* home.observeRun({
								projectId: project,
								hostId: source,
								threadId: q.threadId,
								runId: q.runId,
								phase: q.phase,
								usedByTriggerAndModel: q.usedByTriggerAndModel,
								...(q.committedSpend !== undefined ? { committedSpend: q.committedSpend } : {}),
								...(q.workItemId !== undefined ? { workItemId: q.workItemId } : {}),
								...(q.grantToken !== undefined ? { grantToken: q.grantToken } : {}),
							});
							if (q.phase === "ended") wakeHome(project);
							return observed;
						}
						case "room-wakes": {
							const { ack } = yield* decode(
								Schema.Struct({
									ack: Schema.optionalKey(
										Schema.Struct({ batch: Schema.String, thread: ThreadId, generation: gen }),
									),
								}),
								body,
							);
							return yield* home.roomWakes(project, source, ack);
						}
						case "events-report":
							return yield* records.acceptReport(project, yield* decode(ReportSubmit, body));
						case "events-routes":
							return yield* records.acceptRoutes(
								project,
								source,
								yield* decode(RoutesDeclare, body),
							);
						case "room-cards": {
							const q = yield* decode(Schema.Struct({ after: Schema.String }), body);
							return yield* home.roomCards(
								project,
								source,
								q.after,
								yield* Clock.currentTimeMillis,
							);
						}
						case "dream-context":
							return yield* home.dreamContext(
								project,
								source,
								yield* decode(Schema.Struct({ ...DreamContext.fields, ...runner }), body),
							);
						case "publication":
							return yield* home.publication(
								project,
								source,
								yield* decode(Schema.Struct({ ...Publication.fields, ...runner, pid: gen }), body),
							);
						case "source-mask": {
							const q = yield* decode(
								Schema.Struct({ thread: ThreadId, spans: PromptSourceBatch }),
								body,
							);
							return yield* home.mask(project, q.thread, q.spans);
						}
						case "principal-role":
						case "principal-mount": {
							const q = yield* decode(placed, body);
							const principal =
								action === "principal-role" ? home.principalRole : home.principalMount;
							return yield* principal(project, source, q.thread, q.epoch);
						}
						case "principal-tool": {
							const p = yield* decode(
								Schema.Struct({
									...runner,
									task: gen,
									tool: ExecutiveTool,
									principalGeneration: gen,
									args: Schema.Record(Schema.String, Schema.Unknown),
									id: RequestId,
								}),
								body,
							);
							return yield* home.principalTool(
								project,
								source,
								p.thread,
								p.epoch,
								p.tool,
								p.principalGeneration,
								p.instance,
								p.task,
								p.args,
								p.id,
							);
						}
						case "location": {
							const r = yield* decode(
								Schema.Struct({
									thread: ThreadId,
									host: HostId,
									epoch: gen,
									staffId: Schema.optionalKey(StaffId),
								}),
								body,
							);
							return {
								current: yield* home.location(project, r.thread, r.host, r.epoch, r.staffId),
							};
						}
						case "inspect": {
							const req = yield* decode(
								Schema.Struct({
									threadId: ThreadId,
									epoch: gen,
									missionId: Schema.NonEmptyString,
									generation: gen,
									work: Schema.optionalKey(
										Schema.Struct({ run: Schema.optionalKey(Schema.NonEmptyString) }),
									),
								}),
								body,
							);
							return yield* home.inspect(
								project,
								source,
								req.threadId,
								req.epoch,
								req.missionId,
								req.generation,
								req.work ? { ...req.work, at: yield* Clock.currentTimeMillis } : undefined,
							);
						}
						case "move":
							return yield* moves.settle(project, source, body);
					}
					const req = yield* decode(
						Schema.Struct({
							threadId: ThreadId,
							epoch: gen,
							requestId: RequestId,
							cmd: MissionCommand,
						}),
						body,
					);
					if (req.cmd.op !== "mission_dispatch") {
						const outcome = yield* home.actor(
							project,
							source,
							req.threadId,
							req.epoch,
							req.requestId,
							req.cmd,
						);
						wakeHome(project);
						return outcome;
					}
					if (
						config.ops?.threadId !== req.threadId ||
						config.ops.hostId !== source ||
						config.ops.epoch !== req.epoch ||
						req.cmd.opsThreadId !== req.threadId
					)
						return yield* denied();
					const { op, ...args } = req.cmd;
					const outcome = yield* home.apply({
						projectId: project,
						op,
						args,
						ops: config.ops,
						owner: true,
						requestId: req.requestId,
					});
					wakeHome(project);
					return outcome;
				}),
		);
		const dispatchReport = (id: string) =>
			Effect.gen(function* () {
				const row = yield* read((tx) =>
					tx.get<{
						project_id: string;
						thread_id: string;
						home_host_id: string;
						epoch: number;
						command_json: string;
						response_json: string | null;
					}>("SELECT * FROM host_mission_reports WHERE request_id=?", id),
				);
				if (!row) return yield* invalid();
				if (row.response_json) return JSON.parse(row.response_json) as Record<string, unknown>;
				const command = Schema.decodeUnknownSync(MissionCommand)(JSON.parse(row.command_json));
				const res = yield* toHome(row.project_id, "command", {
					threadId: row.thread_id,
					epoch: row.epoch,
					requestId: id,
					cmd: command,
				});
				if (res.code === "wrong_home") {
					yield* missionPhase("retry:coordination-home", id);
					return yield* new HostCallError({
						code: "unavailable",
						message: "The coordination request is waiting for Home adoption.",
					});
				}
				const dispatchedAlert = yield* write((tx, now) => {
					if (
						!tx.run(
							"UPDATE host_mission_reports SET state='settled',response_json=? WHERE request_id=? AND response_json IS NULL",
							canonicalJson(res),
							id,
						).changes ||
						command.op !== "mission_dispatch" ||
						res.status === "applied"
					)
						return false;
					admitDeliverySync(
						tx,
						{
							threadId: row.thread_id,
							placementEpoch: row.epoch,
							requestId: `${id}:dispatch-refused`,
							kind: "message",
							sender: service(row.home_host_id),
							payload: {
								content: [
									{
										type: "text",
										text: `Home refused mission dispatch: ${String(res.code ?? res.status)}`,
									},
								],
								data: { missionId: command.missionId, generation: 1, kind: "dispatch_refused" },
							},
						},
						now,
					);
					return true;
				});
				if (dispatchedAlert) hooks?.onDeliveryWake?.();
				return res;
			});
		const terminal = (thread: string, instance: string, epoch: number, raw: unknown) =>
			Effect.gen(function* () {
				const req = yield* decode(
					Schema.Struct({
						requestId: RequestId,
						missionId: Schema.NonEmptyString,
						generation: gen,
						runId: Schema.optionalKey(Schema.NonEmptyString),
						outcome: Schema.Literals(["succeeded", "failed", "cancelled"]),
						summary: Schema.String.check(Schema.isMaxLength(1024)),
						evidenceDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
					}),
					raw,
				);
				const receipt = yield* write((tx) => {
					const binding = runnerBinding(tx, thread, req.missionId, req.generation, epoch, instance);
					if (!binding) throw denied();
					if (!binding.active || staleRun(binding, req.runId)) return { disposition: "obsolete" };
					const prior = tx.get<{ evidence_digest: string; thread_id: string }>(
						"SELECT evidence_digest,thread_id FROM host_mission_terminals WHERE request_id=?",
						req.requestId,
					);
					if (prior && (prior.evidence_digest !== req.evidenceDigest || prior.thread_id !== thread))
						throw invalid();
					tx.run(
						"INSERT INTO host_mission_terminals(request_id,thread_id,project_id,home_host_id,epoch,mission_id,generation,role,outcome,summary,evidence_digest,command_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
						req.requestId,
						thread,
						binding.project_id,
						binding.home_host_id,
						epoch,
						binding.mission_id,
						binding.generation,
						binding.role,
						req.outcome,
						req.summary,
						req.evidenceDigest,
						binding.run_id
							? canonicalJson({
									op: "mission_member_result",
									missionId: req.missionId,
									generation: req.generation,
									requestId: req.requestId,
									barrierId: binding.barrier_id,
									childThreadId: thread,
									childRunId: binding.run_id,
									childEpoch: epoch,
									outcome: req.outcome,
									summary: req.summary || req.outcome,
									evidenceDigest: req.evidenceDigest,
								})
							: null,
					);
					return { disposition: "accepted" };
				});
				if (receipt.disposition === "accepted") {
					phase.publish({ stage: "after:terminal-outbox", requestId: req.requestId });
					hooks?.onMissionWake?.();
				}
				return receipt;
			});
		const settleCommand = (
			status: Record<string, unknown>,
			missionId: string,
			generation: number,
			packet: Record<string, unknown>,
		) => ({
			op: "mission_settle",
			missionId,
			generation,
			revision: status.revision,
			packet: {
				missionId,
				generation,
				metrics_delta: [],
				goal_progress: [],
				risks_and_stalls: [],
				decisions_needed: [],
				strategic_fact_candidates: [],
				audience: status.audience,
				artifact_refs: [],
				...packet,
			},
		});
		const dispatchTerminal = (r: Terminal) =>
			Effect.gen(function* () {
				const settle = (state: string) =>
					write((tx) =>
						tx.run(
							"UPDATE host_mission_terminals SET state=? WHERE request_id=?",
							state,
							r.request_id,
						),
					);
				const mission = r.role === "mission";
				const unfinished = mission ? yield* read((tx) => timesUnfinished(tx, r)) : 0;
				const status = yield* toHome(r.project_id, "inspect", {
					threadId: r.thread_id,
					epoch: r.epoch,
					missionId: r.mission_id,
					generation: r.generation,
				});
				if (!status.current)
					return yield* settle(status.state === "settled" && mission ? "settled" : "obsolete");
				let cmd: unknown = JSON.parse(r.command_json ?? "{}");
				let requestId = r.request_id;
				if (mission) {
					const evidence = yield* decode(
						Schema.Array(Schema.Struct({ outcome: Schema.String, n: Schema.Int })),
						status.settlementEvidence ?? [],
					);
					const memberMetrics = evidence.map((e) => `${e.n} assignment(s) ${e.outcome}`);
					const summary = r.summary.trim() === "NO_REPLY" ? r.outcome : r.summary || r.outcome;
					const draft = status.settlementDraft
						? yield* decode(MissionSettlementFields, status.settlementDraft)
						: undefined;
					const succeeded = r.outcome === "succeeded";
					const claimed = succeeded ? (draft?.outcome ?? "succeeded") : r.outcome;
					const outcome =
						claimed === "succeeded" && unfinished >= UNFINISHED_LIMIT ? "partial" : claimed;
					if (status.openAssignments && outcome !== "failed" && outcome !== "cancelled") return;
					cmd = settleCommand(status, r.mission_id, r.generation, {
						outcome_summary: summary,
						metrics_delta: memberMetrics,
						goal_progress: succeeded ? [summary] : [],
						risks_and_stalls: succeeded
							? memberMetrics.filter((_, i) => evidence[i]?.outcome !== "succeeded")
							: [summary],
						decisions_needed: status.decisionsNeeded ?? [],
						strategic_fact_candidates: status.strategicFacts ?? [],
						artifact_refs: status.artifactRefs ?? [],
						...draft,
						outcome,
						...(succeeded ? {} : { outcome_summary: r.summary || r.outcome }),
					});
					requestId = yield* cause(
						1,
						"hudson/mission/settle",
						r.request_id,
						String(status.revision),
						String(r.epoch),
						String(unfinished),
					);
				}
				const res = yield* toHome(r.project_id, "command", {
					threadId: r.thread_id,
					epoch: r.epoch,
					requestId,
					cmd,
				});
				if (res.status === "applied") yield* settle("settled");
				else if (mission && res.code === "review_pending") {
					yield* write((tx, now) => askToFinish(tx, r, String(res.detail), status.returns, now));
					hooks?.onDeliveryWake?.();
				} else if (res.code !== "wrong_home" && (!mission || res.code !== "idempotency_conflict"))
					yield* settle("refused");
			});
		const pinRefused = (project: string, d: MissionDelivery) =>
			Effect.gen(function* () {
				const status = yield* home.inspect(
					project,
					d.hostId,
					d.threadId,
					d.epoch,
					d.missionId,
					d.generation,
				);
				if (!status.current) return true;
				const id = yield* cause(1, "hudson/mission/pin-refused", d.key);
				const cmd = yield* decode(
					MissionCommand,
					d.kind === "launch"
						? {
								op: "mission_member_result",
								missionId: d.missionId,
								generation: d.generation,
								requestId: id,
								barrierId: status.barrierId,
								childThreadId: d.threadId,
								childRunId: status.childRunId,
								childEpoch: d.epoch,
								outcome: "failed",
								refusal: "model_not_found",
								evidenceDigest: sha256Hex(canonicalJson([d.digest, d.hostId, "model_not_found"])),
							}
						: settleCommand(status, d.missionId, d.generation, {
								outcome: "failed",
								outcome_summary: "The requested model is unavailable on the target host.",
								risks_and_stalls: ["model_not_found"],
							}),
				);
				const accepted = yield* home.actor(project, d.hostId, d.threadId, d.epoch, id, cmd);
				return accepted.status === "applied";
			});
		const drain = (project: string, destination: string) =>
			home.drain(
				project,
				(d) => {
					const send = network.send(project, d.hostId, "deliver", { ...d });
					return (d.kind === "launch" ? missionAgents.launch(project, d, send) : send).pipe(
						Effect.flatMap((r) =>
							r.refusal === "model_not_found" && (d.kind === "launch" || d.kind === "dispatch")
								? pinRefused(project, d)
								: Effect.succeed(r.accepted === true),
						),
					);
				},
				destination,
				(w) =>
					network
						.send(project, w.hostId, "work-deliver", { ...w })
						.pipe(Effect.map((r) => r.accepted === true)),
			);
		const investigate = (project: string, now: number) =>
			Effect.gen(function* () {
				const work = yield* home.investigation(project, now);
				if (!work) return;
				if (work.cursor > 0) yield* missionPhase("before:investigator-resume", work.pass);
				const dispatch = yield* network
					.send(project, work.host, "investigator-slice", { ...work })
					.pipe(Effect.result);
				if (dispatch._tag === "Failure")
					yield* home.blockInvestigation(project, work, now, "host_unavailable");
				else if (
					dispatch.success.accepted === false &&
					dispatch.success.reason === "model_unavailable"
				)
					yield* home.blockInvestigation(project, work, now);
			});
		const pumps = yield* FiberMap.make<string>();
		const runningPumps = new Set<string>();
		const dirtyPumps = new Set<string>();
		const lastHomePumpMs = new Map<string, number>();
		const homeNextDueMs = new Map<string, number | null>();
		const forgetRetries = new Map<
			string,
			{ project: string; peerId: string; dueMs: number; failures: number }
		>();
		const pruneForgetRetries = (project: string, livePeerIds?: ReadonlySet<string>) => {
			let removed = false;
			for (const [key, entry] of forgetRetries) {
				if (entry.project === project && !livePeerIds?.has(entry.peerId)) {
					forgetRetries.delete(key);
					removed = true;
				}
			}
			return removed;
		};
		const dirtyHomeScopes = new Set<string>();
		let forcePumpAll = false;
		const markHomeDirty = (scope?: string) => {
			if (scope !== undefined) dirtyHomeScopes.add(scope);
			else forcePumpAll = true;
		};
		const wakeHome = (scope?: string) => {
			markHomeDirty(scope);
			hooks?.onMissionWake?.();
		};
		const refreshHomeDueMs = (project: string, now: number) =>
			home
				.maintenanceConnection(project, (db) =>
					db.readQueryOnly((tx) => {
						const row = tx.get<{ readonly due: number | null }>(
							`SELECT MIN(due) AS due FROM (
								SELECT MIN(deadline_ms) AS due FROM barriers WHERE state='waiting' AND deadline_ms>?
								UNION ALL
								SELECT MIN(deadline_ms) FROM barrier_members WHERE terminal_state IS NULL AND deadline_ms>?
								UNION ALL
								SELECT MIN(deadline_ms) FROM executive_direct_runs WHERE scope=? AND state='direct' AND deadline_ms>?
								UNION ALL
								SELECT MIN(due_ms) FROM mission_outbox WHERE state='ready' AND due_ms>?
								UNION ALL
								SELECT MIN(lease_until_ms) FROM mission_outbox WHERE state='leased' AND lease_until_ms>?
								UNION ALL
								SELECT MIN(next_ms) FROM domain_watches WHERE status='active' AND next_ms>?
								UNION ALL
								SELECT MIN(next_ms) FROM investigator_schedules WHERE status='active' AND next_ms>?
								UNION ALL
								SELECT MIN(due_ms) FROM investigator_passes WHERE state='running' AND due_ms>?
								UNION ALL
								SELECT MIN(due_ms) FROM signal_occurrences WHERE notice IS NULL AND tier>1 AND due_ms>?
								UNION ALL
								SELECT MIN(expires_ms) FROM executive_presence WHERE expires_ms>?
								UNION ALL
								SELECT MIN(q.started_ms + s.question_ms) FROM executive_question_window q, executive_room_settings s WHERE s.id=1 AND q.started_ms + s.question_ms>?
								UNION ALL
								SELECT MIN(snooze_until) FROM event_groups WHERE state='snoozed' AND snooze_until>?
								UNION ALL
								SELECT MIN(next_ms) FROM executive_sweep_clock WHERE next_ms>?
								UNION ALL
								SELECT MIN(h.retry_ms) FROM held_connector_approvals h JOIN executive_effects e USING(scope,effect_key) JOIN decisions d ON d.id=h.decision WHERE h.scope=? AND e.state IN ('held','unknown') AND d.state='answered' AND d.answered_option='Approve' AND h.retry_ms>?
							)`,
							now,
							now,
							project,
							now,
							now,
							now,
							now,
							now,
							now,
							now,
							now,
							now,
							now,
							now,
							project,
							now,
						);
						return withOutboxDue(tx, now, row?.due ?? null);
					}),
				)
				.pipe(
					Effect.tap((nextDue) =>
						Effect.sync(() => {
							const prev = homeNextDueMs.get(project);
							homeNextDueMs.set(project, nextDue);
							if (
								nextDue !== null &&
								nextDue < now + HOME_IDLE_FALLBACK_MS &&
								(prev === undefined || prev === null || nextDue < prev)
							) {
								hooks?.onMissionWake?.();
							}
						}),
					),
					Effect.ignore,
				);
		const schedule = (key: string, work: Effect.Effect<unknown, HostCallError>) => {
			if (runningPumps.has(key)) {
				if (key.startsWith("drain:") || key.startsWith("home:")) dirtyPumps.add(key);
				return Effect.void;
			}
			runningPumps.add(key);
			return FiberMap.run(
				pumps,
				key,
				work.pipe(
					Effect.ignore,
					Effect.ensuring(
						Effect.sync(() => {
							runningPumps.delete(key);
							if (dirtyPumps.delete(key)) {
								if (key.startsWith("home:")) dirtyHomeScopes.add(key.slice("home:".length));
								hooks?.onMissionWake?.();
							}
						}),
					),
				),
				{ onlyIfMissing: true },
			);
		};
		const migratedOps = new Set<string>();
		const pumpHome = (project: string, host: string, epoch: number, now: number) =>
			Effect.gen(function* () {
				const route = yield* home.homeRoute(project);
				if (route && route.homeEpoch > epoch && (host === self || route.homeHostId === self))
					yield* network.adopt(project, host, route);
				if ((route?.homeHostId ?? host) !== self) {
					homeNextDueMs.delete(project);
					if (pruneForgetRetries(project)) hooks?.onMissionWake?.();
					return;
				}
				yield* home.resumeLaunches(project);
				const cfg = yield* network.lookup(project);
				yield* home.resumeOutbox(project);
				const peerIds = new Set(cfg.peers.map((p) => p.hostId));
				if (pruneForgetRetries(project, peerIds)) hooks?.onMissionWake?.();
				if (
					cfg.ops &&
					!migratedOps.has(project) &&
					(yield* home.installOps(project, cfg.ops.threadId, cfg.ops.hostId, cfg.ops.epoch))
				)
					migratedOps.add(project);
				for (const peer of cfg.peers) {
					const forgetKey = `${project}\0${peer.hostId}`;
					const retryEntry = forgetRetries.get(forgetKey);
					if (retryEntry && now < retryEntry.dueMs) continue;
					if (retryEntry)
						forgetRetries.set(forgetKey, { ...retryEntry, dueMs: Number.POSITIVE_INFINITY });
					yield* schedule(
						`forget:${project}:${peer.hostId}`,
						home
							.syncForget(project, peer.hostId, (rows) =>
								network.send(project, peer.hostId, "source-forget", {
									rows,
									homeEpoch: cfg.homeEpoch ?? 1,
								}),
							)
							.pipe(
								Effect.result,
								Effect.tap((res) =>
									Effect.gen(function* () {
										if (res._tag === "Success") {
											forgetRetries.delete(forgetKey);
											if (res.success) {
												dirtyHomeScopes.add(project);
												hooks?.onMissionWake?.();
											}
											return;
										}
										const currentCfg = yield* network.lookup(project).pipe(Effect.result);
										const currentRoute = yield* home.homeRoute(project).pipe(Effect.result);
										const stillHome =
											currentRoute._tag === "Success"
												? (currentRoute.success?.homeHostId ??
														(currentCfg._tag === "Success"
															? currentCfg.success.homeHostId
															: host)) === self
												: currentCfg._tag === "Success" && currentCfg.success.homeHostId === self;
										const stillPeer =
											currentCfg._tag === "Success" &&
											currentCfg.success.peers.some((p) => p.hostId === peer.hostId);
										if (!stillHome || !stillPeer) {
											forgetRetries.delete(forgetKey);
											return;
										}
										const failures = (forgetRetries.get(forgetKey)?.failures ?? 0) + 1;
										const backoffMs = Math.min(5_000, 500 * 2 ** Math.min(failures - 1, 4));
										const failNow = yield* Clock.currentTimeMillis;
										forgetRetries.set(forgetKey, {
											project,
											peerId: peer.hostId,
											dueMs: failNow + backoffMs,
											failures,
										});
										hooks?.onMissionWake?.();
									}),
								),
							),
					);
				}
				const withDueRefresh = <A, E>(work: Effect.Effect<A, E>) =>
					route?.homeHostId === self
						? work.pipe(Effect.ensuring(refreshHomeDueMs(project, now)))
						: work;
				yield* schedule(`investigator:${project}`, withDueRefresh(investigate(project, now)));
				yield* schedule(`scan:${project}`, withDueRefresh(home.scan(project, now)));
				yield* schedule(`seats:${project}`, home.resumeSeats(project));
				yield* schedule(
					`asks:${project}`,
					withDueRefresh(
						home.exchangeAsks(project, now, (host, d) =>
							network.send(project, host, "deliver", { ...d }),
						),
					),
				);
				yield* schedule(`agents:${project}`, missionAgents.look(project, now));
				yield* schedule(`expire:${project}`, withDueRefresh(home.expire(project, now)));
				yield* schedule(
					`sweep:${project}`,
					withDueRefresh(
						home
							.sweep(project, now, (host, thread, epoch, run) =>
								network.send(project, host, "worker-observation", { thread, epoch, run }).pipe(
									Effect.map((r) => ({
										running: r.running === true,
										lastProgress: Number(r.lastProgress),
									})),
								),
							)
							.pipe(Effect.ignore),
					),
				);
				for (const destination of new Set([self, ...cfg.peers.map((p) => p.hostId)]))
					yield* schedule(
						`drain:${project}:${destination}`,
						withDueRefresh(drain(project, destination)),
					);
			});
		const claimDue = <A extends { request_id: string }>(table: string, now: number) =>
			Effect.gen(function* () {
				const hasDue = yield* read(
					(tx) =>
						tx.get(
							`SELECT 1 FROM ${table} s WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch) AND state='ready' AND due_ms<=? LIMIT 1`,
							now,
						) !== undefined,
				);
				if (!hasDue) return [] as A[];
				return yield* write((tx) => {
					const rows = tx.all<A>(
						`SELECT * FROM ${table} s WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch) AND state='ready' AND due_ms<=? ORDER BY due_ms,request_id LIMIT 16`,
						now,
					);
					for (const r of rows)
						tx.run(`UPDATE ${table} SET due_ms=? WHERE request_id=?`, now + 1000, r.request_id);
					return rows;
				});
			});
		const tick = () =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const projects = yield* read((tx) =>
					tx.all<{ project: string; host: string; epoch: number; peersJson: string | null }>(
						"SELECT json_extract(value_json,'$.projectId') AS project,json_extract(value_json,'$.homeHostId') AS host,coalesce(json_extract(value_json,'$.homeEpoch'),1) AS epoch,json_extract(value_json,'$.peers') AS peersJson FROM kv WHERE key >= ? AND key < ?",
						...kvPrefixBounds("mission_network:"),
					),
				);
				const activeProjects = new Set(projects.map((p) => p.project));
				const liveForgetPeers = new Map<string, Set<string>>();
				for (const { project, host, peersJson } of projects) {
					if (host !== self) continue;
					const ids = new Set<string>();
					try {
						const parsed: unknown = JSON.parse(peersJson ?? "[]");
						for (const p of Array.isArray(parsed) ? parsed : [])
							if (typeof p?.hostId === "string") ids.add(p.hostId);
					} catch {}
					liveForgetPeers.set(project, ids);
				}
				for (const key of homeNextDueMs.keys()) {
					if (!activeProjects.has(key)) homeNextDueMs.delete(key);
				}
				for (const key of lastHomePumpMs.keys()) {
					if (!activeProjects.has(key)) lastHomePumpMs.delete(key);
				}
				for (const [key, entry] of forgetRetries) {
					const peerIds = liveForgetPeers.get(entry.project);
					if (!peerIds?.has(entry.peerId)) forgetRetries.delete(key);
				}
				const pumpAll = forcePumpAll;
				forcePumpAll = false;
				for (const { project, host, epoch } of projects) {
					const last = lastHomePumpMs.get(project);
					const dirty = dirtyHomeScopes.delete(project);
					const dueAt = homeNextDueMs.get(project);
					let forgetDue = false;
					for (const entry of forgetRetries.values()) {
						if (entry.project === project && now >= entry.dueMs) {
							forgetDue = true;
							break;
						}
					}
					const due =
						last === undefined ||
						now - last >= HOME_IDLE_FALLBACK_MS ||
						(dueAt !== undefined && dueAt !== null && now >= dueAt) ||
						forgetDue;
					if (pumpAll || dirty || due) {
						lastHomePumpMs.set(project, now);
						yield* schedule(`home:${project}`, pumpHome(project, host, epoch, now));
					}
				}
				for (const r of yield* claimDue<Terminal>("host_mission_terminals", now))
					yield* schedule(`terminal:${r.request_id}`, dispatchTerminal(r));
				for (const r of yield* claimDue<{ request_id: string }>("host_mission_reports", now))
					yield* schedule(`report:${r.request_id}`, dispatchReport(r.request_id));
			});
		const nextDueMs = () =>
			read((tx) => {
				const tDue = tx.get<{ readonly due: number | null }>(
					"SELECT MIN(s.due_ms) AS due FROM host_mission_terminals s WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch) AND s.state='ready'",
				)?.due;
				const rDue = tx.get<{ readonly due: number | null }>(
					"SELECT MIN(s.due_ms) AS due FROM host_mission_reports s WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch) AND s.state='ready'",
				)?.due;
				let earliest: number | null =
					typeof tDue === "number" && typeof rDue === "number"
						? Math.min(tDue, rDue)
						: typeof tDue === "number"
							? tDue
							: typeof rDue === "number"
								? rDue
								: null;
				for (const due of homeNextDueMs.values()) {
					if (due !== null && (earliest === null || due < earliest)) {
						earliest = due;
					}
				}
				for (const entry of forgetRetries.values()) {
					if (Number.isFinite(entry.dueMs) && (earliest === null || entry.dueMs < earliest)) {
						earliest = entry.dueMs;
					}
				}
				return earliest;
			});
		const assignmentTool = makeMissionToolHandler(
			store,
			(id) =>
				dispatchReport(id).pipe(
					Effect.retry({
						schedule: Schedule.spaced("250 millis"),
						while: (e) => e.code === "unavailable",
					}),
				),
			hooks?.onMissionWake,
		);
		const publish = (
			project: string,
			thread: string,
			instance: string,
			epoch: number,
			pid: number,
			raw: unknown,
		) =>
			Effect.gen(function* () {
				const q = yield* decode(Publication, raw);
				if (!q.release)
					yield* missionPhase(
						q.partial ? "before:assistant-partial" : "before:assistant-publication",
						thread,
					);
				const key = publicationKey(instance, q.token);
				yield* write((tx, now) => {
					if (q.release) tx.run("DELETE FROM kv WHERE key=?", key);
					else if (
						!tx.run(
							"INSERT OR REPLACE INTO kv SELECT ?,json_object('boot_id',boot_id,'process_start',process_start),1,? FROM runners WHERE runner_instance_id=? AND pid=? AND state='connected'",
							key,
							now,
							instance,
							pid,
						).changes
					)
						throw denied();
				});
				const packet = { ...q, thread, epoch, instance, pid };
				return yield* viaHome(project, "publication", packet, () =>
					home.publication(project, self, packet),
				);
			});
		const authorizeEffect = (
			thread: string,
			epoch: number,
			raw: { tool: string; runId?: string; missionId: string; generation: number },
		) =>
			Effect.gen(function* () {
				const assignment = yield* read((tx) =>
					tx.get<MissionBinding>(
						"SELECT * FROM host_mission_assignments WHERE thread_id=? AND mission_id=? AND generation=? AND active=1",
						thread,
						raw.missionId,
						raw.generation,
					),
				);
				if (!assignment || staleRun(assignment, raw.runId)) return yield* denied();
				const completed = raw.tool === "effect_completed";
				const status = yield* toHome(assignment.project_id, "inspect", {
					threadId: thread,
					epoch,
					missionId: raw.missionId,
					generation: raw.generation,
					...(completed ? { work: raw.runId ? { run: raw.runId } : {} } : {}),
				});
				if (!status.current || !status.canWrite || (raw.runId && status.childRunId !== raw.runId))
					return yield* denied();
				if (completed)
					yield* store
						.setKv(`mission-progress:${thread}:${assignment.run_id ?? assignment.mission_id}`, {
							generation: assignment.generation,
						})
						.pipe(Effect.mapError(unavailable));
				return { authorized: true, delegatedPaths: status.delegatedPaths };
			});
		const opsSpawn = (
			project: string,
			thread: string,
			epoch: number,
			raw: unknown,
		): Effect.Effect<Record<string, unknown>, HostCallError> =>
			Effect.gen(function* () {
				const req = yield* decode(
					Schema.Struct({
						tool: Schema.Literal("spawn_agent"),
						args: Schema.Struct({
							message: Schema.NonEmptyString,
							target_host: Schema.optionalKey(HostId),
							...ModelSelectionRequestSchema.fields,
						}),
						taskId: gen,
						taskCreatedMs: gen,
						callId: Schema.NonEmptyString,
					}),
					raw,
				);
				const config = yield* network.lookup(project);
				const id = yield* cause(
					req.taskCreatedMs,
					"hudson/mission/ops",
					thread,
					String(req.taskId),
					req.callId,
				);
				const signature = sha256Hex(canonicalJson(req));
				const cmd = yield* write((tx, now) => {
					const prior = tx.get<{ signature: string; command_json: string }>(
						"SELECT signature,command_json FROM host_mission_tool_intents WHERE request_id=?",
						id,
					);
					if (prior) {
						if (prior.signature !== signature) throw invalid();
						return JSON.parse(prior.command_json);
					}
					const cmd = {
						op: "mission_dispatch",
						missionId: encodeUlidAt(now),
						opsThreadId: thread,
						missionThreadId: `thr_${encodeUlidAt(now)}`,
						causeKey: id,
						brief: req.args.message,
						audience: ["owner"],
						targetHostId: req.args.target_host ?? self,
						...Schema.decodeUnknownSync(ModelSelectionRequestSchema)(req.args),
					};
					tx.run(
						"INSERT INTO host_mission_tool_intents(request_id,signature,command_json) VALUES(?,?,?)",
						id,
						signature,
						canonicalJson(cmd),
					);
					tx.run(
						"INSERT INTO host_mission_reports(request_id,thread_id,project_id,home_host_id,epoch,command_json) VALUES(?,?,?,?,?,?)",
						id,
						thread,
						project,
						config.homeHostId,
						epoch,
						canonicalJson(cmd),
					);
					return cmd;
				});
				hooks?.onMissionWake?.();
				return {
					releaseOps: true,
					missionId: cmd.missionId,
					target: cmd.missionThreadId,
					generation: 1,
					disposition: "queued",
				};
			});
		const tool = (thread: string, instance: string, epoch: number, raw: unknown) =>
			Effect.gen(function* () {
				const role = yield* read((tx) =>
					tx.get<{ role: string; project_id: string; pid: number }>(
						"SELECT t.role,r.pid,coalesce(t.project_id,t.account_id) AS project_id FROM threads t JOIN runners r USING(thread_id) WHERE t.thread_id=? AND r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND t.placement_state='here'",
						thread,
						instance,
						epoch,
					),
				);
				if (!role?.project_id) return yield* denied();
				const project = role.project_id;
				const name = Schema.is(Schema.Struct({ tool: Schema.String }))(raw) ? raw.tool : "";
				switch (name) {
					case "investigator_receipt": {
						const q = yield* decode(
							Schema.Struct({ requestId: RequestId, completed: Schema.Boolean }),
							raw,
						);
						const work = yield* read((tx) =>
							tx.get<{ pass: string; cursor: number; generation: number }>(
								"SELECT json_extract(payload_json,'$.data.pass') AS pass,json_extract(payload_json,'$.data.cursor') AS cursor,json_extract(payload_json,'$.data.generation') AS generation FROM deliveries WHERE request_id=? AND thread_id=? AND json_extract(sender_json,'$.id')='investigator' AND json_extract(payload_json,'$.data.kind')='investigation'",
								q.requestId,
								thread,
							),
						);
						if (!work) return yield* denied();
						return yield* toHome(project, "investigator-receipt", {
							...work,
							thread,
							epoch,
							completed: q.completed,
						});
					}
					case "dream_context":
						return yield* toHome(project, "dream-context", {
							...(yield* decode(DreamContext, raw)),
							thread,
							instance,
							epoch,
						});
					case "prompt_publication":
						if (role.pid <= 0) return yield* denied();
						return yield* publish(project, thread, instance, epoch, role.pid, raw);
					case "prompt_sources": {
						const { spans } = yield* decode(Schema.Struct({ spans: PromptSourceBatch }), raw);
						return yield* viaHome(project, "source-mask", { thread, spans }, () =>
							home.mask(project, thread, spans),
						);
					}
					case "principal_mount":
						return yield* toHome(project, "principal-mount", { thread, epoch });
				}
				const scoped = Schema.decodeUnknownOption(ScopedTool)(raw);
				if (
					scoped._tag === "Some" &&
					!(name === "work_review" && scoped.value.args.assignmentId === undefined)
				) {
					const req = scoped.value;
					const id = yield* cause(
						req.taskCreatedMs,
						"hudson/executive/tool",
						thread,
						String(req.taskId),
						req.callId,
					);
					return yield* toHome(project, "principal-tool", {
						thread,
						epoch,
						tool: req.tool,
						principalGeneration: req.principalGeneration,
						instance,
						task: req.taskId,
						args: req.args,
						id,
					});
				}
				const authority = Schema.Struct({
					tool: Schema.Literals(["authorize_effect", "effect_completed"]),
					runId: Schema.optionalKey(Schema.NonEmptyString),
					missionId: Schema.NonEmptyString,
					generation: gen,
				});
				if (Schema.is(authority)(raw)) return yield* authorizeEffect(thread, epoch, raw);
				if (role.role !== "ops") return yield* assignmentTool(thread, instance, epoch, raw);
				return yield* opsSpawn(project, thread, epoch, raw);
			});
		const resolveRole = (thread: string, epoch: number) =>
			Effect.gen(function* () {
				const placement = yield* read((tx) =>
					tx.get<{ scope: string | null; fenced: string | null; ordinary: number }>(
						"SELECT (t.kind='direct' AND t.role='assistant' AND t.staff_id IS NULL) AS ordinary, coalesce(t.project_id,t.account_id) AS scope,(SELECT value_json FROM kv WHERE key='executive_fence:'||t.thread_id) AS fenced FROM threads t WHERE thread_id=?",
						thread,
					),
				);
				if (!placement) return "quarantined_reader";
				const scope = placement.scope;
				if (!scope) return placement.fenced ? "quarantined_reader" : "ordinary";
				const reply = yield* viaHome(scope, "principal-role", { thread, epoch }, () =>
					home.principalRole(scope, self, thread, epoch),
				).pipe(Effect.catch(() => Effect.succeed({ role: "quarantined_reader" })));
				const { role, seat, generation } = yield* decode(
					Schema.Struct({
						seat: Schema.optionalKey(Schema.String),
						generation: Schema.optionalKey(gen),
						role: PrincipalRole,
					}),
					reply,
				);
				if (placement.fenced) {
					const fence = yield* decode(
						Schema.Struct({
							project: Schema.String,
							seat: Schema.optionalKey(Schema.String),
							generation: Schema.optionalKey(gen),
						}),
						JSON.parse(placement.fenced),
					);
					if (
						role === "ordinary" ||
						role === "unregistered" ||
						fence.project !== scope ||
						(fence.seat &&
							(seat !== fence.seat || !generation || generation < (fence.generation ?? 1)))
					)
						return "quarantined_reader";
				}
				if (role !== "unregistered") return role;
				return placement.ordinary ? "ordinary" : "quarantined_reader";
			});
		const observeRun = (input: Parameters<typeof home.observeRun>[0]) =>
			viaHome(
				input.projectId,
				"run-observed",
				{
					threadId: input.threadId,
					runId: input.runId,
					phase: input.phase,
					usedByTriggerAndModel: input.usedByTriggerAndModel,
					...(input.committedSpend !== undefined ? { committedSpend: input.committedSpend } : {}),
					...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
					...(input.grantToken !== undefined ? { grantToken: input.grantToken } : {}),
				},
				() => home.observeRun(input),
			);
		return {
			agents: missionAgents,
			home,
			network,
			terminal,
			tool,
			tick,
			nextDueMs,
			markHomeDirty,
			moves,
			maintenance,
			resolveRole,
			observeRun,
		};
	});
}
