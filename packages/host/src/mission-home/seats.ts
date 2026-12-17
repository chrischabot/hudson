import {
	DIRECT_RUN_OPS,
	principalCommand,
	provisionPrincipal,
} from "@hudson/project/executive-grants";
import type { ProjectGrantClaims, ProjectOutcome } from "@hudson/project/home";
import { configureInvestigator } from "@hudson/project/investigator";
import { canonicalJson } from "@hudson/protocol/canonical";
import { StandingMissionSeat } from "@hudson/protocol/executive";
import { Domain } from "@hudson/protocol/executive-connectors";
import { AccountId, HostId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { missionPhase } from "../mission-phase.ts";
import { MEMBER_JOIN_SQL } from "./constants.ts";
import type { MissionHomeContext } from "./context.ts";
import { forbidden, readTx, unavailable, wireOutcome, writeTx } from "./support.ts";
import type { ApplyParams, HomeSeatSetup, MissionHomeApply } from "./types.ts";

export function fencePrincipalSeatChange(
	ctx: MissionHomeContext,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	params: ApplyParams,
	commandArgs: Record<string, unknown>,
) {
	return Effect.gen(function* () {
		const revokeSeat = params.op === "executive_principal_revoke";
		if (
			!(
				grant.seat === "owner" &&
				(revokeSeat ||
					(params.op === "executive_principal_set" &&
						["chief", "manager", "dream", "ops"].includes(String(params.args.role)) &&
						Schema.is(ThreadId)(params.args.threadId)))
			)
		)
			return undefined;
		const seat = revokeSeat
			? String(params.args.seatId)
			: `${String(params.args.role)}:${grant.projectId}`;
		const hasReceipt = (tx: SqliteReadSyncTx) =>
			!!tx.get(
				`SELECT 1 FROM ${
					Schema.is(AccountId)(grant.projectId) ? "account_receipts" : "receipts"
				} WHERE idempotency_key=?`,
				`req:${params.requestId}`,
			);
		const { previous, receipted } = yield* ctx.homeRead(db, grant, params.op, (tx) => ({
			receipted: hasReceipt(tx),
			previous: tx.get<{
				thread_id: string;
				generation: number;
				host_id: string;
				epoch: number;
			}>(
				"SELECT s.thread_id,s.generation,p.host_id,p.epoch FROM executive_principals s LEFT JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.seat_id=?",
				grant.projectId,
				seat,
			),
		}));
		yield* missionPhase("after:seat-generation-read", params.requestId);
		const thread = revokeSeat ? previous?.thread_id : params.args.threadId;
		if (
			receipted ||
			!Schema.is(ThreadId)(thread) ||
			(previous &&
				(revokeSeat ? params.args.generation : params.args.expectedGeneration) !==
					previous.generation)
		)
			return undefined;
		const place = Schema.decodeUnknownOption(
			Schema.Struct({ hostId: HostId, epoch: Schema.Int.check(Schema.isGreaterThan(0)) }),
		)(params.args.placement);
		if (params.args.placement !== undefined && place._tag === "None")
			return { status: "refused" as const, code: "invalid_args" as const };
		const requested =
			revokeSeat && previous
				? { hostId: previous.host_id, epoch: previous.epoch }
				: place._tag === "Some"
					? place.value
					: undefined;
		const position = yield* ctx.transport.locateSeat(
			grant.projectId,
			thread,
			requested?.hostId ?? ctx.issuer,
		);
		if (
			position &&
			requested &&
			(position.hostId !== requested.hostId || position.epoch !== requested.epoch)
		)
			return { status: "refused" as const, code: "stale_grant" as const };
		const target = {
			hostId: position?.hostId ?? requested?.hostId ?? ctx.issuer,
			epoch: position?.epoch ?? requested?.epoch ?? 1,
		};
		const moved = previous && previous.thread_id !== thread ? previous : undefined;
		const old = moved
			? yield* ctx.transport.locateSeat(
					grant.projectId,
					moved.thread_id,
					moved.host_id ?? ctx.issuer,
				)
			: undefined;
		if (old && moved && (old.hostId !== moved.host_id || old.epoch !== moved.epoch))
			return { status: "refused" as const, code: "stale_grant" as const };
		const placed = canonicalJson({ ...commandArgs, placement: target });
		const generation = (previous?.generation ?? 0) + 1;
		const plan = canonicalJson([
			...(moved
				? [
						{
							thread: moved.thread_id,
							host: moved.host_id ?? ctx.issuer,
							epoch: moved.epoch ?? 1,
							writer: old?.writer ?? null,
							revoke: false,
						},
					]
				: []),
			{
				thread,
				host: target.hostId,
				epoch: target.epoch,
				writer: position?.writer ?? null,
				revoke: revokeSeat,
			},
		]);
		const now = yield* Clock.currentTimeMillis;
		const reserved = yield* ctx.homeWrite(db, grant, params.op, (tx) => {
			if (hasReceipt(tx)) return "receipted";
			const pending = tx.get<{
				request_id: string;
				command: string;
				source_args: string;
				fence_plan: string;
				operation: string;
			}>(
				"SELECT * FROM seat_changes WHERE scope=? AND (seat=? OR thread=? OR request_id=?)",
				grant.projectId,
				seat,
				thread,
				params.requestId,
			);
			if (pending) {
				if (
					pending.operation !== params.op ||
					pending.request_id !== params.requestId ||
					pending.command !== placed ||
					pending.source_args !== canonicalJson(commandArgs)
				)
					return false;
				return pending.fence_plan;
			}
			const current = tx.get<{ generation: number }>(
				"SELECT generation FROM executive_principals WHERE scope=? AND seat_id=?",
				grant.projectId,
				seat,
			);
			if (current?.generation !== previous?.generation) return false;
			const insert = (ready: number) =>
				tx.run(
					"INSERT INTO seat_changes(scope,seat,thread,request_id,command,generation,source_args,ready,fence_plan,operation) VALUES(?,?,?,?,?,?,?,?,?,?)",
					grant.projectId,
					seat,
					thread,
					params.requestId,
					placed,
					generation,
					canonicalJson(commandArgs),
					ready,
					plan,
					params.op,
				);
			tx.exec("SAVEPOINT preview_seat");
			try {
				insert(1);
				principalCommand(
					tx,
					{ grant, requestId: params.requestId, op: params.op, args: commandArgs },
					now,
				);
			} catch {
				return false;
			} finally {
				tx.exec("ROLLBACK TO preview_seat");
				tx.exec("RELEASE preview_seat");
			}
			insert(0);
			return plan;
		});
		if (!reserved) return { status: "refused" as const, code: "stale_grant" as const };
		if (reserved !== "receipted") {
			for (const part of JSON.parse(reserved) as {
				thread: string;
				host: string;
				epoch: number;
				writer: number | null;
				revoke: boolean;
			}[])
				yield* ctx.transport.fenceSeat(
					grant.projectId,
					part.thread,
					part.host,
					seat,
					generation,
					part.epoch,
					part.writer,
					part.revoke,
				);
			yield* writeTx(
				db,
				(tx) =>
					tx.run(
						"UPDATE seat_changes SET ready=1 WHERE scope=? AND request_id=? AND command=? AND generation=?",
						grant.projectId,
						params.requestId,
						placed,
						generation,
					),
				forbidden,
			);
		}
		return undefined;
	});
}

export function mintPostApplyGrant(
	ctx: MissionHomeContext,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	params: ApplyParams,
	outcome: ProjectOutcome,
) {
	return Effect.gen(function* () {
		if (outcome.status !== "ok" || !params.owner || params.token) return wireOutcome(outcome);
		let issued: ProjectGrantClaims | undefined;
		if (params.op === "executive_principal_set") {
			const role = String(params.args.role) as ProjectGrantClaims["seat"];
			const threadId = String(params.args.threadId);
			const row = yield* readTx(db, (tx) =>
				tx.get<{
					seat_id: string;
					host_id: string | null;
					epoch: number | null;
					workspace: string;
					generation: number;
					permissions: string;
					audience: string;
				}>(
					"SELECT s.*,p.host_id,p.epoch FROM executive_principals s LEFT JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.seat_id=? AND s.thread_id=? AND s.active=1 AND s.role=? AND s.generation=?",
					params.projectId,
					String(outcome.result.seatId),
					threadId,
					role,
					Number(outcome.result.generation),
				),
			);
			if (!row) return yield* forbidden();
			issued = {
				...grant,
				seat: role,
				...(row.host_id && row.epoch
					? { actorPlacement: { hostId: row.host_id, epoch: row.epoch } }
					: {}),
				seatId: row.seat_id,
				threadId,
				actorId: threadId,
				workspace: row.workspace,
				generation: row.generation,
				allowedOps: JSON.parse(row.permissions),
				audience: JSON.parse(row.audience),
			};
		} else if (params.op === "work_assign" || params.op === "work_review_assign") {
			const reviewing = params.op === "work_review_assign";
			const seatId = String(reviewing ? params.args.reviewerSeatId : params.args.seatId);
			const itemId = String(params.args.workItemId);
			const binding = yield* readTx(db, (tx) =>
				tx.get<{ thread_id: string; generation: number; revision: number; run_id: string }>(
					`SELECT s.thread_id,s.generation,w.revision,w.run_id FROM staff_seats s JOIN work_items w ON w.id=?
					WHERE s.id=? AND s.state='active' AND s.thread_id IS NOT NULL AND w.status='in_progress'
					AND ((?=0 AND w.assignee_seat_id=s.id AND w.run_id=? AND w.revision=?)
						OR (?=1 AND EXISTS(SELECT 1 FROM work_review_assignments a WHERE a.id=? AND a.revision=w.revision AND a.reviewer_seat_id=s.id AND a.reviewer_generation=s.generation)))`,
					itemId,
					seatId,
					Number(reviewing),
					String(params.args.runId ?? ""),
					Number(outcome.result.revision ?? 0),
					Number(reviewing),
					params.requestId,
				),
			);
			if (binding)
				issued = {
					...grant,
					actorId: seatId,
					seatId,
					seat: "staff",
					threadId: binding.thread_id,
					generation: binding.generation,
					allowedOps: [reviewing ? "work_review" : "work_evidence", "work_usage"],
					workBinding: {
						itemId,
						revision: binding.revision,
						runId: binding.run_id,
						...(reviewing ? { reviewAssignment: params.requestId } : {}),
					},
				};
		}
		if (!issued) return wireOutcome(outcome);
		const grantToken = yield* ctx.signGrant(issued);
		return { ...wireOutcome(outcome), result: { ...outcome.result, grantToken } };
	});
}

function seatAt(
	tx: SqliteReadSyncTx,
	project: string,
	peer: string,
	thread: string,
	epoch: number,
) {
	const principal = tx.get<{
		active: number;
		seat_id: string;
		generation: number;
		role: string;
		permissions: string;
		activated_ms: number;
		host_id: string | null;
		epoch: number | null;
	}>(
		"SELECT s.*,p.host_id,p.epoch FROM executive_principals s LEFT JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.thread_id=?",
		project,
		thread,
	);
	if (principal)
		return {
			principal,
			placed: !!principal.active && principal.host_id === peer && principal.epoch === epoch,
		};
	const member = tx.get<{
		generation: number;
		remaining_depth: number;
		contract_json: string;
		revising: number;
	}>(
		`SELECT m.generation,bm.remaining_depth,bm.contract_json,EXISTS(SELECT 1 FROM review_jobs j WHERE j.mission_id=m.id) AS revising ${MEMBER_JOIN_SQL} ORDER BY bm.rowid DESC LIMIT 1`,
		thread,
		peer,
		epoch,
	);
	if (member) return { member };
	return {
		staff: tx.get<{ generation: number | null }>(
			"SELECT max(CASE WHEN host_id=? AND state='active' THEN generation END) AS generation FROM staff_seats WHERE thread_id=? GROUP BY thread_id",
			peer,
			thread,
		),
	};
}

export function makeSeatOps(ctx: MissionHomeContext) {
	return {
		principalRole: (project: string, peer: string, thread: string, epoch: number) =>
			ctx.boundRead(
				project,
				(tx) => {
					if (
						tx.get(
							"SELECT 1 FROM seat_changes c LEFT JOIN executive_principals p ON c.scope=p.scope AND c.seat=p.seat_id WHERE c.scope=? AND (c.thread=? OR p.thread_id=?)",
							project,
							thread,
							thread,
						)
					)
						return { role: "quarantined_reader" };
					const at = seatAt(tx, project, peer, thread, epoch);
					if (at.principal)
						return {
							seat: at.principal.seat_id,
							generation: at.principal.generation,
							role: at.placed ? at.principal.role : "quarantined_reader",
						};
					if (at.member) {
						const role = JSON.parse(at.member.contract_json).role;
						return { role: role === "staff" ? "assigned_staff" : role };
					}
					if (!at.staff) return { role: "unregistered" };
					return { role: at.staff.generation === null ? "quarantined_reader" : "staff" };
				},
				forbidden,
			),
		principalMount: (project: string, peer: string, thread: string, epoch: number) =>
			ctx.boundRead(
				project,
				(tx) => {
					const turnHeld = !!tx.get(
						"SELECT 1 FROM executive_mission_holds h JOIN missions m ON m.id=h.mission_id AND m.generation=h.generation WHERE m.current=1 AND m.state IN ('running','waiting','reserved') AND (m.mission_thread_id=? OR EXISTS(SELECT 1 FROM barriers b JOIN barrier_members bm ON bm.barrier_id=b.id WHERE b.mission_id=m.id AND b.generation=m.generation AND bm.child_thread_id=? AND bm.terminal_state IS NULL)) LIMIT 1",
						thread,
						thread,
					);
					const watermark =
						tx.get<{ ms: number }>(
							"SELECT coalesce(max(forgotten_ms),0) AS ms FROM mem_source_tombstones WHERE source_home=?",
							project,
						)?.ms ?? 0;
					const at = seatAt(tx, project, peer, thread, epoch);
					if (at.principal) {
						const row = at.principal;
						if (!at.placed) throw forbidden();
						const directRun =
							row.role === "ops" &&
							tx.get(
								"SELECT 1 FROM executive_direct_runs WHERE scope=? AND thread=? AND state='direct'",
								project,
								thread,
							);
						return {
							role: row.role,
							generation: row.generation,
							turnHeld,
							watermark: Math.max(watermark, row.activated_ms),
							names: directRun
								? DIRECT_RUN_OPS
								: [
										...Schema.decodeUnknownSync(Schema.Array(Schema.String))(
											JSON.parse(row.permissions),
										),
										...(row.role === "ops" ? ["spawn_agent"] : []),
										...(row.role === "dream" ? [] : ["report_problem"]),
									],
						};
					}
					if (!at.member) {
						if (at.staff?.generation == null) throw forbidden();
						return {
							role: "staff",
							generation: at.staff.generation,
							watermark,
							turnHeld,
							names: [],
						};
					}
					const contract = Schema.decodeUnknownSync(
						Schema.Struct({
							role: Schema.Literals(["staff", "reviewer", "leaf"]),
							read_domains: Schema.optionalKey(Schema.Array(Domain)),
							write_paths: Schema.Array(Schema.String),
							standingSeat: Schema.optionalKey(StandingMissionSeat),
							stage: Schema.optionalKey(Schema.String),
							inputs: Schema.optionalKey(Schema.Array(Schema.String)),
						}),
					)(JSON.parse(at.member.contract_json));
					const seat = contract.standingSeat;
					if (
						seat &&
						!tx.get(
							"SELECT 1 FROM staff_seats WHERE id=? AND thread_id=? AND host_id=? AND generation=? AND state='active'",
							seat.id,
							thread,
							peer,
							seat.generation,
						)
					)
						throw forbidden();
					const staff = contract.role === "staff";
					const reviewer = contract.role === "reviewer";
					return {
						role: staff ? "assigned_staff" : contract.role,
						generation: at.member.generation,
						turnHeld,
						watermark,
						names: [
							...(!reviewer && contract.read_domains?.length ? ["connector_read"] : []),
							"read",
							"grep",
							"list_files",
							"tool_search",
							"view_image",
							"report_problem",
							"compare_paths",
							"send_input",
							"await",
							...(!reviewer && contract.write_paths.length ? ["apply_patch"] : []),
							"mission_artifact_publish",
							...(reviewer || at.member.revising || contract.inputs?.length
								? ["mission_artifact_read"]
								: []),
							...(!seat && reviewer && contract.stage === "review" ? ["work_review"] : []),
							...(seat ? ["review_artifact", "work_review", "work_evidence"] : []),
							...(staff ? ["strategic_candidate", "history_search", "close_agent"] : []),
							...(staff && at.member.remaining_depth > 0 ? ["spawn_agent"] : []),
						],
					};
				},
				forbidden,
			),
		installHomeSeats: (scope: string, setup: HomeSeatSetup) =>
			ctx.boundWrite(scope, (tx) => {
				for (const [role, thread] of [
					...(setup.chief ? [["chief", setup.chief] as const] : []),
					["dream", setup.dream] as const,
				]) {
					const seat = role === "chief" ? `chief:${scope}` : `investigator:${scope}`;
					if (tx.get("SELECT 1 FROM executive_principals WHERE scope=? AND seat_id=?", scope, seat))
						continue;
					provisionPrincipal(
						tx,
						scope,
						role,
						thread,
						role === "chief" ? ["chief", "owner"] : ["research"],
						seat,
					);
					tx.run(
						"INSERT INTO mission_placements VALUES(?,?,1) ON CONFLICT(thread_id) DO NOTHING",
						thread,
						setup.host,
					);
				}
				if (tx.get("SELECT 1 FROM investigator_schedules WHERE id='daily-investigator'")) return;
				const created =
					tx.get<{ created_at: number }>(
						`SELECT created_at FROM ${setup.chief ? "account_meta" : "project_meta"}`,
					)?.created_at ?? 0;
				configureInvestigator(tx, scope, {
					id: "daily-investigator",
					thread: setup.dream,
					sources: [setup.source],
					firstMs: created + 86400000,
					intervalMs: 86400000,
					family: "pro",
				});
			}),
		location: (project: string, thread: string, host: string, epoch: number, staffId?: string) =>
			ctx.boundRead(
				project,
				(tx) =>
					(!staffId ||
						(Schema.is(ProjectId)(project) &&
							!!tx.get(
								"SELECT 1 FROM staff_seats WHERE id=? AND thread_id=? AND host_id=? AND state='active'",
								staffId,
								thread,
								host,
							))) &&
					!!tx.get(
						"SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?",
						thread,
						host,
						epoch,
					),
			),
	};
}

export function makeSeatLifecycle(ctx: MissionHomeContext, apply: MissionHomeApply) {
	return {
		installOps: (scope: string, thread: string, host: string, epoch: number) =>
			Effect.gen(function* () {
				const state = yield* ctx.useDb(scope, (db) =>
					readTx(db, (tx) => ({
						active: ctx.boundHome(tx, scope),
						installed: !!tx.get(
							"SELECT 1 FROM executive_principals WHERE scope=? AND seat_id=?",
							scope,
							`ops:${scope}`,
						),
					})),
				);
				if (!state.active) return false;
				if (state.installed) return true;
				const result = yield* apply({
					projectId: scope,
					op: "executive_principal_set",
					owner: true,
					requestId: yield* mintUuidv7,
					args: {
						role: "ops",
						threadId: thread,
						audience: ["owner"],
						placement: { hostId: host, epoch },
					},
				});
				if (result.status !== "applied")
					return yield* unavailable({ message: "Ops seat is awaiting placement." });
				return true;
			}),
		resumeSeats: (scope: string) =>
			Effect.gen(function* () {
				const rows = yield* ctx.boundRead(scope, (tx) =>
					tx.all<{ request_id: string; command: string; operation: string }>(
						"SELECT request_id,operation,source_args AS command FROM seat_changes WHERE scope=?",
						scope,
					),
				);
				for (const row of rows)
					yield* apply({
						projectId: scope,
						op: row.operation,
						requestId: row.request_id,
						args: JSON.parse(row.command),
						owner: true,
					});
			}),
	};
}
