import { encodeUlidAt } from "@hudson/channels/profiles";
import { makeAccountHomeService } from "@hudson/project/account";
import { readTeamLines } from "@hudson/project/agent-match";
import { EXECUTIVE_ROOM_OPS } from "@hudson/project/executive-room";
import { publishExecutiveUpdate } from "@hudson/project/executive-update";
import { type ProjectGrantClaims, verifyProjectGrantToken } from "@hudson/project/home";
import { executiveMemoryRead } from "@hudson/project/memory-commands";
import { inspectObservations } from "@hudson/project/mission-observations";
import { RefusalSignal } from "@hudson/project/refusals";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { ExecutiveDispatchTerms, OwnerSubmissionRef } from "@hudson/protocol/executive";
import type { ConnectorReceipt } from "@hudson/protocol/executive-connectors";
import { AccountId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import {
	attestMemoryChange,
	decodeEventQuery,
	scopedEventHistory,
	scopedSourceQuery,
	verifyHome,
} from "../executive-history.ts";
import { missionPhase } from "../mission-phase.ts";
import type { WorkAsks } from "./asks.ts";
import { applyConnectorOp } from "./connectors.ts";
import { DIRECT_OPS, homeReceipts, OWNER_OPS } from "./constants.ts";
import type { MissionHomeContext } from "./context.ts";
import { applyRoomOp } from "./room-commands.ts";
import { fencePrincipalSeatChange, mintPostApplyGrant } from "./seats.ts";
import { forbidden, homeEpochOf, readTx, scopeAudience, unavailable, writeTx } from "./support.ts";
import type { ApplyParams } from "./types.ts";

const withOpsHost = (terms: unknown, host: string | null | undefined) =>
	host && typeof terms === "object" && terms !== null && !("targetHostId" in terms)
		? { ...terms, targetHostId: host }
		: terms;
const Lines = Schema.Struct({ team: Schema.Array(Schema.String) });
const withTeam = (terms: unknown) =>
	Effect.try({
		try: () =>
			Schema.is(Lines)(terms)
				? { ...(terms as Record<string, unknown>), team: readTeamLines(terms.team) }
				: terms,
		catch: (error) => malformedDispatch("terms", { message: String((error as Error).message) }),
	});
const malformedDispatch = (field: string, error: { readonly message: string }) =>
	new HostCallError({
		code: "invalid",
		message:
			field === "owner_submission_ref"
				? "mission_dispatch needs owner_submission_ref copied exactly from a history_search hit on the owner's request in this thread."
				: `mission_dispatch terms are invalid: ${error.message.slice(0, 400)}`,
	});

export function makeMissionHomeApply(
	ctx: MissionHomeContext,
	confirmPayment: (
		scope: string,
		receipt: typeof ConnectorReceipt.Type,
	) => Effect.Effect<boolean, HostCallError>,
	asks: WorkAsks,
) {
	return (params: ApplyParams) =>
		Effect.scoped(
			Effect.gen(function* () {
				if (params.op === "work_relay") {
					if (!params.owner || params.token !== undefined) return yield* forbidden();
					return {
						status: "applied" as const,
						result: yield* asks.serve(params.projectId, params.args),
					};
				}
				const service = yield* RcMap.get(ctx.registry, params.projectId);
				const db = service.connection;
				if (params.op === "account_init") {
					if (!Schema.is(AccountId)(params.projectId) || !params.owner || params.token)
						return yield* forbidden();
					const data = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							chiefThreadId: ThreadId,
							ownerName: Schema.NonEmptyString,
							timezone: Schema.NonEmptyString,
							replace: Schema.optionalKey(
								Schema.Struct({
									ownerName: Schema.optionalKey(Schema.NonEmptyString),
									timezone: Schema.optionalKey(Schema.NonEmptyString),
								}),
							),
						}),
					)(params.args).pipe(Effect.mapError(forbidden));
					const result = yield* makeAccountHomeService(db)
						.bootstrap({ ...data, accountId: params.projectId, chiefHostId: ctx.issuer })
						.pipe(Effect.mapError(unavailable));
					const seq = yield* readTx(
						db,
						(tx) => tx.get<{ op_seq: number }>("SELECT op_seq FROM account_meta")?.op_seq ?? 0,
					);
					return { status: "applied" as const, seq, result };
				}
				let grant: ProjectGrantClaims;
				let token: string | undefined = params.token;
				if (params.token !== undefined) {
					const presented = params.token;
					grant = yield* Effect.tryPromise({
						try: () =>
							verifyProjectGrantToken(presented, ctx.verify, {
								algorithms: ["ES256"],
								expectedIssuer: ctx.issuer,
								expectedAudience: scopeAudience(params.projectId),
							}),
						catch: forbidden,
					});
				} else {
					if (!params.owner || !(EXECUTIVE_ROOM_OPS.has(params.op) || OWNER_OPS.has(params.op)))
						return yield* forbidden();
					const ops = params.op === "mission_dispatch" ? params.ops : undefined;
					grant = yield* readTx(db, (tx) =>
						ops
							? ctx.actorClaims(tx, params.projectId, ops.threadId, "ops", params.op, {
									hostId: ops.hostId,
									epoch: ops.epoch,
								})
							: ctx.ownerGrant(params.projectId, params.op, homeEpochOf(tx, params.projectId) ?? 1),
					);
				}
				const applied = <A>(result: A) => ({ status: "applied" as const, result });

				if (EXECUTIVE_ROOM_OPS.has(params.op)) {
					const now = yield* Clock.currentTimeMillis;
					return yield* applyRoomOp(ctx, db, grant, params, now);
				}
				if (DIRECT_OPS.has(params.op))
					return applied(yield* ctx.direct(db, grant, params.op, params.args, params.requestId));
				if (["connector_read", "connector_prepare", "connector_reconcile"].includes(params.op))
					return yield* applyConnectorOp(
						ctx,
						confirmPayment,
						db,
						grant,
						params.projectId,
						params.op,
						params.args,
						params.requestId,
					);
				if (params.op === "history_search" && params.args.events === true) {
					const query = yield* decodeEventQuery(params.args);
					return applied({
						hits: yield* ctx.homeRead(db, grant, params.op, (tx) =>
							scopedEventHistory(tx, grant, query),
						),
					});
				}
				if (params.op === "history_search" || params.op === "history_read") {
					if (params.op === "history_read" && params.args.entryId === undefined)
						return yield* forbidden();
					const assignment = grant.investigation;
					const readState = (failed: boolean) =>
						assignment
							? ctx
									.homeWrite(db, grant, params.op, (tx) =>
										tx.run(
											"UPDATE investigator_passes SET failed_cursor=? WHERE id=? AND cursor=? AND thread=? AND generation=? AND state='running' AND json_extract(sources,'$['||cursor||']')=?",
											failed ? assignment.cursor : null,
											assignment.pass,
											assignment.cursor,
											grant.threadId,
											grant.generation ?? 0,
											String(params.args.threadId),
										),
									)
									.pipe(Effect.ignore)
							: Effect.void;
					const hits = yield* scopedSourceQuery(
						ctx.store,
						db,
						grant,
						params.op,
						params.args,
						ctx.transport.remote,
					).pipe(
						Effect.tapError(() => readState(true)),
						Effect.tap(() => readState(false)),
					);
					return applied({ hits });
				}
				if (["account_snapshot", "project_snapshot", "inspect_backstage"].includes(params.op))
					return applied(
						yield* ctx.homeRead(db, grant, params.op, (tx) => {
							if (
								(params.op === "account_snapshot" && !Schema.is(AccountId)(params.projectId)) ||
								(params.op === "project_snapshot" && !Schema.is(ProjectId)(params.projectId))
							)
								throw forbidden();
							const after = Schema.decodeUnknownSync(Schema.String.check(Schema.isMaxLength(128)))(
								params.args.after ?? "",
							);
							const missions = tx.all<{
								id: string;
								state: string;
								generation: number;
								revision: number;
							}>(
								`SELECT m.id,m.state,m.generation,m.revision FROM missions m WHERE m.current=1 AND m.id>? AND (?=1 OR EXISTS(SELECT 1 FROM json_each(m.audience) a,json_each(?) r WHERE r.value<>'owner' AND a.value IN ('*',r.value))) ORDER BY m.id LIMIT 17`,
								after,
								Number(grant.seat === "owner"),
								canonicalJson(grant.audience),
							);
							const page = missions.slice(0, 16);
							const last = missions[15];
							return {
								scope: grant.projectId,
								homeEpoch: grant.homeEpoch,
								missions: page,
								...(params.op === "inspect_backstage"
									? {
											observations: inspectObservations(
												tx,
												grant,
												page.map((m) => m.id),
											),
										}
									: {}),
								...(missions.length > 16 && last ? { after: last.id } : {}),
							};
						}),
					);
				if (params.op === "memory_read") {
					const now = yield* Clock.currentTimeMillis;
					return applied(
						yield* ctx.homeWrite(db, grant, params.op, (tx) => {
							const hits = executiveMemoryRead(tx, grant, params.args, params.requestId, now);
							if (grant.seat !== "owner") return { hits };
							const unresolvedMirrors = tx.all(
								"SELECT mirror_root AS mirrorRoot,rel_path AS relPath,disk_digest AS diskDigest FROM mirror_redactions WHERE scope=? ORDER BY mirror_root,rel_path",
								grant.projectId,
							);
							return { hits, unresolvedMirrors };
						}),
					);
				}
				const ownerDispatch =
					params.op === "mission_dispatch" &&
					(grant.seat === "manager" ||
						grant.seat === "chief" ||
						(grant.seat === "ops" &&
							(!params.owner || "terms" in params.args || "owner_submission_ref" in params.args)));
				let commandArgs = params.args;
				if (params.op === "memory_write") {
					grant = yield* attestMemoryChange(
						ctx.store,
						db,
						grant,
						params.args,
						ctx.transport.remote,
					);
					token = undefined;
				} else if (
					params.op === "decision_answer" ||
					params.op === "requested_briefing" ||
					ownerDispatch
				) {
					const ref = yield* Schema.decodeUnknownEffect(OwnerSubmissionRef)(
						params.args.owner_submission_ref,
					).pipe(
						Effect.mapError((error) =>
							ownerDispatch ? malformedDispatch("owner_submission_ref", error) : forbidden(),
						),
					);
					const ops = ownerDispatch
						? yield* readTx(
								db,
								(tx) =>
									tx.get<{ thread_id: string; host_id: string | null }>(
										"SELECT s.thread_id,p.host_id FROM executive_principals s LEFT JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.role='ops' AND s.active=1",
										params.projectId,
									),
								forbidden,
							)
						: undefined;
					if (ownerDispatch && !ops) return yield* forbidden();
					const terms = ownerDispatch
						? yield* Schema.decodeUnknownEffect(ExecutiveDispatchTerms)(
								withOpsHost(
									yield* asks.condition(
										db,
										grant,
										yield* withTeam(params.args.terms),
										sha256Hex(canonicalJson(ref)),
									),
									ops?.host_id,
								),
								{ onExcessProperty: "error" },
							).pipe(Effect.mapError((error) => malformedDispatch("terms", error)))
						: undefined;
					const hit = yield* ctx.submittedObjective(
						db,
						grant,
						params.op,
						ref,
						terms && {
							operation: "mission_dispatch",
							target: params.projectId,
							terms,
							allowUnpinned: true,
						},
					);
					if (
						params.op === "requested_briefing" &&
						!hit.audience.some((id) => id === "*" || id === "owner")
					)
						return yield* forbidden();
					if (terms) {
						if (
							!terms.audience.every((id) => hit.audience.includes("*") || hit.audience.includes(id))
						)
							return yield* forbidden();
						if (!ops) return yield* forbidden();
						const causeKey = sha256Hex(canonicalJson(ref));
						const cause = Buffer.from(causeKey, "hex");
						commandArgs = {
							...terms,
							causeKey,
							opsThreadId: ops.thread_id,
							missionId: encodeUlidAt(0, cause.subarray(0, 16)),
							missionThreadId: `thr_${encodeUlidAt(0, cause.subarray(16, 32))}`,
						};
					}
					grant = { ...grant, ownerObjective: { ...hit.objective, submission: hit.submission } };
					token = undefined;
				}
				if (params.op === "requested_briefing" || params.op === "owner_status_update") {
					const now = yield* Clock.currentTimeMillis;
					const result = yield* writeTx(
						db,
						(tx) => {
							verifyHome(tx, grant, params.op);
							return publishExecutiveUpdate(
								tx,
								grant,
								params.op,
								commandArgs,
								params.requestId,
								now,
							);
						},
						({ cause }) =>
							cause instanceof RefusalSignal &&
							(cause.receipt.code === "update_too_long" || cause.receipt.code === "invalid_args")
								? new HostCallError({
										code: "invalid",
										message: `${params.op} refused (${cause.receipt.code}): ${cause.receipt.detail} ${cause.receipt.remedy}`,
									})
								: forbidden(),
					);
					return applied(result);
				}
				if (params.op === "mission_dispatch" && commandArgs.team)
					yield* ctx.transport.refreshAgents(params.projectId);
				if (params.ops && params.op === "mission_dispatch")
					yield* missionPhase("before:mission_dispatch", params.requestId);
				const fenced = yield* fencePrincipalSeatChange(ctx, db, grant, params, commandArgs);
				if (fenced) return fenced;
				const mutation = service
					.apply({
						requestId: params.requestId,
						op: params.op,
						args: commandArgs,
						grantToken: token ?? (yield* ctx.signGrant(grant)),
						grant,
					})
					.pipe(Effect.mapError(unavailable));
				const outcome = yield* params.op === "memory_write" && params.args.action === "forget"
					? ctx.underPublicationGate(
							params.projectId,
							ctx.drainPublications(params.projectId, db).pipe(
								Effect.andThen(
									ctx.transport.checkpoint(params.projectId, db, params.requestId, true),
								),
								Effect.andThen(mutation),
								Effect.tap(() =>
									ctx.transport.checkpoint(params.projectId, db, params.requestId, false),
								),
							),
						)
					: mutation;
				return yield* mintPostApplyGrant(ctx, db, grant, params, outcome);
			}),
		).pipe(
			Effect.tap((receipt) =>
				Effect.sync(() => {
					if (!homeReceipts.hasSubscribers) return;
					const ref = Schema.decodeUnknownOption(OwnerSubmissionRef)(
						params.args.owner_submission_ref,
					);
					const result = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(
						"result" in receipt ? receipt.result : undefined,
					);
					const subject =
						result._tag === "Some"
							? (result.value.missionId ?? result.value.decisionId)
							: undefined;
					homeReceipts.publish({
						...(typeof subject === "string" ? { subject } : {}),
						...(ref._tag === "Some"
							? { submissionDigest: ref.value.submissionDigest, thread: ref.value.threadId }
							: {}),
						scope: params.projectId,
						requestId: params.requestId,
						op: params.op === "room_control" ? params.args.operation : params.op,
						status: receipt.status,
						digest: sha256Hex(JSON.stringify(receipt)),
					});
				}),
			),
		);
}
