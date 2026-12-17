import { EXECUTIVE_ROOM_OPS } from "@hudson/project/executive-room";
import { HOME_ITEM_VIEWS, HOME_READ_VIEWS, type HomeReadView } from "@hudson/project/home-views";
import type { ObservedCommittedSpend, ObservedRunUsageRow } from "@hudson/project/work";
import { canonicalJson } from "@hudson/protocol/canonical";
import { MISSION_OPERATIONS, WORK_PROOF_OPERATIONS } from "@hudson/protocol/executive";
import { newestFamily } from "@hudson/protocol/harness-models";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { proposeProjectSetup } from "../executive-evaluation.ts";
import { missionPhase } from "../mission-phase.ts";
import { materializeHomeSeats, materializeProjectSetup } from "../project-setup.ts";
import {
	contracted,
	ownerOnly,
	type ProjectPublication,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const ACCOUNT_HOME_OPS = new Set([
	"executive_principal_set",
	"executive_principal_revoke",
	"account_init",
	"requested_briefing",
	"owner_status_update",
	"decision_open",
	"decision_answer",
	"decision_default",
	"memory_write",
	"fast_path",
	"prepare_commit",
	"fast_path_finish",
	"fast_path_open",
	"effect_authorize",
	"effect_revoke",
	"effect_receipts",
	"mission_effect",
	"account_snapshot",
	"project_snapshot",
	"inspect_backstage",
	"connector_read",
	"connector_prepare",
	"connector_reconcile",
	"memory_read",
	"history_read",
	"history_search",
	"work_relay",
]);
const PROJECT_HOME_OPS = new Set([
	"project_init",
	"project_pause",
	"project_resume",
	"project_archive",
	"staff_propose",
	"staff_transition",
]);
const LIFECYCLE_OPS = new Set(["project_pause", "project_resume", "project_archive"]);
export const makeProjectHandlers = (deps: SspDeps): SspHandlers => {
	const {
		deliveries,
		dispatchSspCall,
		exchange,
		identity,
		inference,
		missionHome,
		missions,
		onMissionWake,
		policy,
		projects,
		publicationSelect,
		publishProject,
		store,
		triggerDeliveryWake,
	} = deps;
	const installLocalOps = (
		projectId: string,
		config: Effect.Success<ReturnType<typeof missions.network.lookup>> | undefined,
	) =>
		config?.ops && config.homeHostId === identity.hostId
			? missionHome.installOps(projectId, config.ops.threadId, config.ops.hostId, config.ops.epoch)
			: Effect.void;
	const homeRead = (
		projectId: string,
		isOwner: boolean,
		params: Record<string, unknown>,
		nowMs: number,
	) =>
		Effect.gen(function* () {
			const view = String(params.view) as HomeReadView;
			if (!HOME_READ_VIEWS.includes(view)) {
				return yield* Effect.fail(
					new HostCallError({
						code: "invalid",
						message: `There is no ${view} view. Choose one of ${HOME_READ_VIEWS.join(", ")}.`,
					}),
				);
			}
			if (HOME_ITEM_VIEWS.has(view) && typeof params.id !== "string") {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: `View ${view} requires an id` }),
				);
			}
			const projection = yield* missionHome.read(projectId, isOwner, view, {
				...(typeof params.limit === "number" ? { limit: params.limit } : {}),
				...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
				...(typeof params.id === "string" ? { id: params.id } : {}),
				...(typeof params.query === "string" ? { query: params.query } : {}),
			});
			return {
				view,
				asOf: nowMs,
				seq: projection.page.asOfSeq,
				rows: projection.page.items,
				...(projection.page.nextCursor
					? {
							nextCursor: Buffer.from(JSON.stringify(projection.page.nextCursor)).toString(
								"base64url",
							),
						}
					: {}),
			};
		});
	const projectRead: SspHandler = ({ req, params, nowMs }) =>
		homeRead(String(params.projectId ?? ""), req.isOwnerSocket, params, nowMs);
	const projectGet: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			const { projectId } = params as SspParams<"project.get">;
			const mapObj = asRecord(
				yield* store.getKv("host:projects").pipe(Effect.mapError(mapStoreErr)),
			);
			const project = mapObj[projectId];
			if (!project) {
				return yield* Effect.fail(
					new HostCallError({
						code: "not_found",
						message: `Project ${projectId} not found`,
					}),
				);
			}
			const threads = yield* store
				.read((tx) =>
					tx.all<Record<string, unknown>>(
						"SELECT * FROM threads WHERE project_id = ? AND lifecycle != 'deleted'",
						projectId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			return { project, threads };
		}),
	);
	const setDirectoryStatus = (projectId: string, status: string, reqId: string, nowMs: number) =>
		store
			.write((tx) => {
				const directory = asRecord(
					JSON.parse(
						tx.get<{ value_json: string }>("SELECT value_json FROM kv WHERE key='host:projects'")
							?.value_json ?? "{}",
					),
				);
				const current = asRecord(directory[projectId]);
				if (!directory[projectId] || current.status === status) return;
				const record = { ...current, status, updatedAtMs: nowMs };
				const key = `project.updated/${reqId}`;
				tx.run(
					"UPDATE kv SET value_json=?,revision=revision+1,updated_ms=? WHERE key='host:projects'",
					canonicalJson({ ...directory, [projectId]: record }),
					nowMs,
				);
				tx.run(
					"INSERT INTO kv VALUES(?,?,1,?) ON CONFLICT(key) DO NOTHING",
					key,
					canonicalJson({ kind: "project.updated", project: record }),
					nowMs,
				);
				tx.run(
					"INSERT INTO project_publications(event_key) VALUES(?) ON CONFLICT(event_key) DO NOTHING",
					key,
				);
				for (const event of tx.all<ProjectPublication>(
					`${publicationSelect} WHERE p.seq>? ORDER BY p.seq`,
					projects.headSeq,
				))
					publishProject(event);
			})
			.pipe(Effect.mapError(mapStoreErr));
	const chiefThreadIds = store
		.read((tx) =>
			tx
				.all<{ readonly thread_id: string }>(
					"SELECT thread_id FROM threads WHERE kind = 'chief' AND placement_state = 'here' AND lifecycle != 'deleted' ORDER BY thread_id",
				)
				.map((row) => row.thread_id),
		)
		.pipe(Effect.mapError(mapStoreErr));
	const chiefControl = (kind: "pause" | "resume", reqId: string, reason?: string) =>
		Effect.gen(function* () {
			const threadIds = yield* chiefThreadIds;
			if (threadIds.length === 0)
				return yield* new HostCallError({
					code: "not_found",
					message: "There is no chief thread on this host.",
				});
			for (const threadId of threadIds)
				yield* policy.applyControl(
					{
						kind,
						target: { scope: "thread", target: threadId },
						...(reason !== undefined ? { reason } : {}),
					},
					`${reqId}/${threadId}`,
					{ kind: "owner_device", id: identity.principalId },
				);
			return threadIds;
		});
	const chiefStatus: SspHandler = contracted(({ nowMs }) =>
		Effect.gen(function* () {
			const { chiefThread, chiefPaused } = yield* store
				.read((tx) => {
					const thread = tx.get<Record<string, unknown>>(
						"SELECT * FROM threads WHERE kind = 'chief' AND lifecycle != 'deleted' ORDER BY updated_ms DESC LIMIT 1",
					);
					return {
						chiefThread: thread,
						chiefPaused:
							thread !== undefined &&
							tx.get(
								"SELECT 1 FROM suspensions WHERE scope = 'thread' AND target = ? AND reason = 'user'",
								String(thread.thread_id),
							) !== undefined,
					};
				})
				.pipe(Effect.mapError(mapStoreErr));
			const accountHalted = yield* policy.service.getSettings.pipe(
				Effect.map((settings) => settings.accountHalt?.set === true),
				Effect.orElseSucceed(() => false),
			);
			const projects = Object.values(
				asRecord(yield* store.getKv("host:projects").pipe(Effect.mapError(mapStoreErr))),
			);
			return {
				hostId: identity.hostId,
				chiefThread: chiefThread ?? null,
				halted: accountHalted || chiefPaused,
				projectsCount: projects.length,
				generatedAtMs: nowMs,
			};
		}),
	);
	const chiefHalt: SspHandler = contracted(({ params, reqId }) =>
		chiefControl("pause", reqId, (params as SspParams<"chief.halt">).reason).pipe(
			Effect.map((threadIds) => ({ halted: true, threadIds })),
		),
	);
	const chiefResume: SspHandler = contracted(({ reqId }) =>
		chiefControl("resume", reqId).pipe(Effect.map((threadIds) => ({ halted: false, threadIds }))),
	);
	return {
		"mission.network.configure": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const result = yield* missions.network.enroll(params);
				yield* installLocalOps(result.projectId, yield* missions.network.lookup(result.projectId));
				onMissionWake?.(result.projectId);
				return result;
			}),
		),
		"project.list": contracted(() =>
			Effect.gen(function* () {
				const mapObj = asRecord(
					yield* store.getKv("host:projects").pipe(Effect.mapError(mapStoreErr)),
				);
				return { projects: Object.values(mapObj) };
			}),
		),
		"project.get": projectGet,
		"project.read": projectRead,
		"project.create": contracted(({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const create = params as SspParams<"project.create">;
				const projectId = create.projectId ?? `proj_${generateDaemonUlid(nowMs)}`;
				const name = create.name;
				const slug = create.slug ?? name.toLowerCase().replace(/[^a-z0-9-]+/gu, "-");
				const terms = canonicalJson(params);
				const key = `project.created/${reqId}`;
				const project = yield* store
					.write((tx) => {
						const previous = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key=?",
							key,
						);
						if (previous) {
							const existing = JSON.parse(previous.value_json);
							return existing.terms === terms ? existing.project : null;
						}
						const directory = asRecord(
							JSON.parse(
								tx.get<{ value_json: string }>(
									"SELECT value_json FROM kv WHERE key='host:projects'",
								)?.value_json ?? "{}",
							),
						);
						if (directory[projectId]) return null;
						const record = {
							...params,
							projectId,
							name,
							slug,
							status: "active",
							createdAtMs: nowMs,
							updatedAtMs: nowMs,
						};
						tx.run(
							"INSERT INTO kv VALUES('host:projects',?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=kv.revision+1,updated_ms=excluded.updated_ms",
							canonicalJson({ ...directory, [projectId]: record }),
							nowMs,
						);
						tx.run(
							"INSERT INTO kv VALUES(?,?,1,?)",
							key,
							canonicalJson({ terms, kind: "project.created", project: record }),
							nowMs,
						);
						return record;
					})
					.pipe(Effect.mapError(mapStoreErr));
				if (!project)
					return yield* new HostCallError({
						code: "conflict",
						message: "Project creation conflicts with an existing registration.",
					});
				yield* missionPhase("before:project-created-publish", reqId);
				yield* store
					.write((tx) => {
						tx.run(
							"INSERT INTO project_publications(event_key) VALUES(?) ON CONFLICT(event_key) DO NOTHING",
							key,
						);
						for (const event of tx.all<ProjectPublication>(
							`${publicationSelect} WHERE p.seq>? ORDER BY p.seq`,
							projects.headSeq,
						))
							publishProject(event);
					})
					.pipe(Effect.mapError(mapStoreErr));
				yield* missionPhase("after:project-created-delivery", reqId);
				return { projectId: project.projectId, project };
			}),
		),
		"project.op": ({ req, params, reqId, nowMs }) =>
			Effect.gen(function* () {
				const projectId = String(params.projectId ?? "");
				if (!projectId) {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: "project.op requires projectId",
						}),
					);
				}
				const op = String(params.op ?? "");
				const accountOp =
					MISSION_OPERATIONS.has(op) || EXECUTIVE_ROOM_OPS.has(op) || ACCOUNT_HOME_OPS.has(op);
				if (projectId.startsWith("acct_") && !accountOp)
					return yield* new HostCallError({
						code: "invalid",
						message: "Unknown Account Home operation.",
					});
				if (accountOp || WORK_PROOF_OPERATIONS.has(op) || PROJECT_HOME_OPS.has(op)) {
					const homeArgs = asRecord(params.args);
					if (op === "room_setup_preview" && req.isOwnerSocket) {
						const config = yield* missions.network.lookup(projectId);
						const catalog = yield* inference.catalogue.models(config.profileId).pipe(
							Effect.mapError(
								() =>
									new HostCallError({
										code: "unavailable",
										message: "The subscription catalogue is unavailable.",
									}),
							),
						);
						const pick = (order: readonly string[]) =>
							order.map((f) => newestFamily(catalog.models, f, (m) => m.slug)?.slug).find(Boolean);
						const manager = pick(["pro", "codex", "vision", "mini"]),
							ops = pick(["pro"]);
						if (!manager || !ops)
							return yield* new HostCallError({
								code: "unavailable",
								message: "Enroll an executive subscription model before creating the project.",
							});
						homeArgs.models = {
							manager,
							ops,
							specialist: pick(["vision", "pro", "codex", "mini"]),
						};
						homeArgs.profile = config.profileId;
						delete homeArgs.proposal;
						const session = yield* inference.admittedSessionRef(config.profileId);
						if (session && typeof homeArgs.goal === "string" && homeArgs.goal.length <= 2048) {
							const proposed = yield* proposeProjectSetup(homeArgs.goal, manager, (init) =>
								exchange(init, () =>
									Effect.runPromise(inference.authorizeQualification(config.profileId, session)),
								),
							);
							if (proposed) homeArgs.proposal = proposed;
						}
					}
					if (op === "room_setup_complete")
						return yield* new HostCallError({
							code: "forbidden",
							message: "Project activation requires the confirmed team.",
						});
					const route = yield* missions.network
						.lookup(projectId)
						.pipe(Effect.option, Effect.map(Option.getOrUndefined));
					// invariant(mission-control-13): a project has one Home. A computer that only takes part in it never starts a second one.
					if (
						(op === "project_init" || op === "account_init") &&
						route &&
						route.homeHostId !== identity.hostId
					)
						return yield* new HostCallError({
							code: "conflict",
							message: "This project already has its Home on another computer.",
						});
					const result = yield* missionHome.apply({
						projectId,
						op,
						args: homeArgs,
						requestId: reqId,
						owner: req.isOwnerSocket,
						...(typeof params.grantToken === "string" ? { token: params.grantToken } : {}),
					});
					if (result.status === "applied" && (op === "project_init" || op === "account_init")) {
						yield* installLocalOps(projectId, route);
						if (req.isOwnerSocket && !params.grantToken) {
							yield* missionHome.configureMirrors(
								projectId,
								asRecord(homeArgs.settings).memoryMirrors,
							);
							const chief =
								op === "account_init" ? String(asRecord(result.result).chiefThreadId) : undefined;
							const setup = yield* materializeHomeSeats(
								projectId,
								identity.hostId,
								route?.profileId,
								chief ?? route?.ops?.threadId,
								chief,
								dispatchSspCall,
								req,
							);
							yield* missionHome.installHomeSeats(projectId, setup);
						}
					}
					if (op === "room_setup_confirm" && req.isOwnerSocket && result.status === "applied") {
						yield* materializeProjectSetup(
							result.result,
							dispatchSspCall,
							req,
							missions.network.enroll,
						);
						const completed = yield* missionHome.apply({
							projectId,
							op: "room_setup_complete",
							args: homeArgs,
							requestId: reqId,
							owner: true,
						});
						if (completed.status === "applied") onMissionWake?.(projectId);
						return completed;
					}
					if (LIFECYCLE_OPS.has(op) && result.status === "applied")
						yield* setDirectoryStatus(
							projectId,
							String(asRecord(result.result).status),
							reqId,
							nowMs,
						);
					if (
						op === "project_archive" &&
						req.isOwnerSocket &&
						result.status === "refused" &&
						result.code === "unknown_project" &&
						asRecord(yield* store.getKv("host:projects").pipe(Effect.mapError(mapStoreErr)))[
							projectId
						]
					) {
						yield* setDirectoryStatus(projectId, "archived", reqId, nowMs);
						return { status: "applied", result: { projectId, status: "archived" } };
					}
					if (result.status === "applied") onMissionWake?.(projectId);
					return result;
				}
				return yield* new HostCallError({
					code: "invalid",
					message: `Unknown Project Home operation: ${op || "(none)"}.`,
				});
			}),
		"project.wake": contracted(({ params, reqId }) =>
			Effect.gen(function* () {
				const { projectId, payload } = params as SspParams<"project.wake">;
				const mgr = yield* store
					.read((tx) =>
						tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
							`SELECT thread_id, placement_epoch FROM threads
											 WHERE project_id = ? AND placement_state = 'here'
											 ORDER BY updated_ms DESC LIMIT 1`,
							projectId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!mgr) {
					return yield* Effect.fail(
						new HostCallError({
							code: "not_found",
							message: `No local thread for project ${projectId}`,
						}),
					);
				}
				const admitted = yield* deliveries
					.admitWake({
						threadId: mgr.thread_id,
						causeDomain: "project.wake",
						causeParts: [projectId, reqId],
						payload: payload ?? { projectId },
						placementEpoch: mgr.placement_epoch,
					})
					.pipe(Effect.mapError(mapStoreErr));
				triggerDeliveryWake();
				return {
					projectId,
					threadId: mgr.thread_id,
					deliveryId: admitted.delivery.delivery_id,
				};
			}),
		),
		run_observed: ({ params }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("run_observed", params)) as {
					readonly projectId: string;
					readonly threadId: string;
					readonly grantToken: string;
					readonly runId: string;
					readonly usedByTriggerAndModel: readonly ObservedRunUsageRow[];
					readonly committedSpend?: readonly ObservedCommittedSpend[];
					readonly phase: "started" | "ended";
					readonly facts: {
						readonly workItemId?: string;
						readonly workerBinding?: { readonly hostId: string };
					};
				};
				return yield* missions.observeRun({
					projectId: decoded.projectId,
					hostId: decoded.facts.workerBinding?.hostId ?? identity.hostId,
					threadId: decoded.threadId,
					runId: decoded.runId,
					phase: decoded.phase,
					usedByTriggerAndModel: decoded.usedByTriggerAndModel,
					...(decoded.committedSpend !== undefined
						? { committedSpend: decoded.committedSpend }
						: {}),
					...(decoded.facts.workItemId !== undefined
						? { workItemId: decoded.facts.workItemId }
						: {}),
					grantToken: decoded.grantToken,
				});
			}),
		"chief.status": chiefStatus,
		"chief.halt": chiefHalt,
		"chief.resume": chiefResume,
	};
};
