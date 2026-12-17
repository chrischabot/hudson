import { EVENT_HOME_OPS, eventHomeOp } from "@hudson/project/event-rules";
import {
	admitRoomOffer,
	applySourceCheckpoint,
	executiveRoom,
	executiveRoomRead,
	openCarrierDecisions,
	READ_ONLY_EXECUTIVE_ROOM_OPS,
	type RoomEventOffer,
	recordAgentReport,
	roomWakes,
} from "@hudson/project/executive-room";
import type { ProjectGrantClaims } from "@hudson/project/home";
import { LectureConsent, recordLectureConsent } from "@hudson/project/lecture-reservations";
import { applyMissionCommand } from "@hudson/project/missions";
import { removeEventRule } from "@hudson/project/unmute";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerRoomControl } from "@hudson/protocol/decisions-executive";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import { LogPlacement } from "@hudson/protocol/frontstage";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { RoomSeat } from "./constants.ts";
import type { MissionHomeContext } from "./context.ts";
import { eventRefusal, forbidden, writeTx } from "./support.ts";
import type { ApplyParams } from "./types.ts";

export function applyRoomOp(
	ctx: MissionHomeContext,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	params: ApplyParams,
	now: number,
) {
	return Effect.gen(function* () {
		const applied = <A>(result: A) => ({ status: "applied" as const, result });
		if (params.token) return yield* forbidden();
		if (params.op === "room_log") {
			const before = (yield* ctx.homeRead(db, grant, params.op, (tx) =>
				executiveRoomRead(
					tx,
					grant.projectId,
					"room_log_access",
					{ roomSeat: params.args.roomSeat, thread: params.args.thread },
					now,
				),
			)) as { host: string; epoch: number; deletion: number };
			if (before.deletion > 0)
				return applied({
					title: "Activity log",
					text: "Log withheld after a source was forgotten.",
					next: null,
				});
			const location = yield* Schema.decodeUnknownEffect(LogPlacement)({
				scope: grant.projectId,
				thread: params.args.thread,
				host: before.host,
				epoch: before.epoch,
				offset: params.args.offset ?? 0,
				charOffset: params.args.charOffset ?? 0,
			}).pipe(Effect.mapError(forbidden));
			return applied(yield* ctx.transport.readLog(location, grant.homeEpoch));
		}
		if (params.op === "room_control") {
			const q = yield* Schema.decodeUnknownEffect(
				Schema.Struct({
					operation: OwnerRoomControl,
					terms: Schema.Record(Schema.String, Schema.Json),
					owner_submission_ref: OwnerSubmissionRef,
					roomSeat: RoomSeat,
				}),
			)(params.args).pipe(Effect.mapError(forbidden));
			if (
				q.operation === "lecture_consent" ||
				q.owner_submission_ref.threadId !== q.roomSeat.thread
			)
				return yield* forbidden();
			const hit = yield* ctx.submittedObjective(db, grant, params.op, q.owner_submission_ref, {
				operation: q.operation,
				target: String(q.terms.missionId ?? q.terms.source ?? q.terms.id ?? params.projectId),
				terms: q.terms,
			});
			return applied(
				yield* ctx.homeWrite(db, grant, params.op, (tx) => {
					ctx.bindRoom(tx, params.projectId, q.roomSeat, now);
					if (["guest_tracker", "signal_ledger", "investigator_status"].includes(q.operation))
						return executiveRoom(tx, params.projectId, q.operation, q.terms, now);
					const key = `control:${sha256Hex(canonicalJson(hit.submission))}`;
					const prior = tx.get<{ result: string }>(
						"SELECT result FROM executive_tool_receipts WHERE id=?",
						key,
					);
					if (prior) return JSON.parse(prior.result) as Record<string, unknown>;
					const result =
						q.operation === "mission_steer" || q.operation === "mission_cancel"
							? applyMissionCommand(
									tx,
									{
										requestId: key,
										op: q.operation,
										args: q.terms,
										grant: { ...grant, seat: "system", allowedOps: [q.operation] },
									},
									now,
								).result
							: executiveRoom(tx, params.projectId, q.operation, q.terms, now);
					tx.run(
						"INSERT INTO executive_tool_receipts(id,binding,result) VALUES(?,?,?)",
						key,
						hit.objective.payloadDigest,
						canonicalJson(result),
					);
					return result;
				}),
			);
		}
		if (params.op === "lecture_consent") {
			const terms = yield* Schema.decodeUnknownEffect(LectureConsent)(params.args.terms, {
				onExcessProperty: "error",
			}).pipe(Effect.mapError(forbidden));
			const ref = yield* Schema.decodeUnknownEffect(OwnerSubmissionRef)(
				params.args.owner_submission_ref,
			).pipe(Effect.mapError(forbidden));
			yield* ctx.submittedObjective(db, grant, params.op, ref, {
				operation: params.op,
				target: terms.thread,
				terms,
			});
			return applied(
				yield* ctx.homeWrite(db, grant, params.op, (tx) => {
					if (params.args.roomSeat !== undefined) {
						const seat = Schema.decodeUnknownSync(RoomSeat)(params.args.roomSeat);
						ctx.bindRoom(tx, params.projectId, seat, now);
						if (ref.threadId !== seat.thread) throw forbidden();
					}
					return recordLectureConsent(tx, params.projectId, grant.homeEpoch, terms, ref, now);
				}),
			);
		}
		if (
			READ_ONLY_EXECUTIVE_ROOM_OPS.has(params.op) ||
			(params.op === "room_briefings" && params.args.cursor !== undefined)
		)
			return applied(
				yield* ctx.homeRead(db, grant, params.op, (tx) =>
					executiveRoomRead(tx, grant.projectId, params.op, params.args, now),
				),
			);
		const source = params.op === "room_source";
		if (source) yield* ctx.transport.checkpoint(params.projectId, db, params.requestId, true);
		const result = yield* ctx
			.homeWrite(db, grant, params.op, (tx) => {
				const outcome = executiveRoom(tx, grant.projectId, params.op, params.args, now);
				if (source) applySourceCheckpoint(db, "pending");
				return outcome;
			})
			.pipe(
				Effect.onError(() =>
					source
						? ctx.transport
								.checkpoint(params.projectId, db, params.requestId, false)
								.pipe(Effect.ignore)
						: Effect.void,
				),
			);
		if (source) {
			yield* writeTx(db, () => applySourceCheckpoint(db, "committed"));
			yield* ctx.transport.checkpoint(params.projectId, db, params.requestId, false);
		}
		return applied(result);
	});
}

export function makeRoomHomeOps(ctx: MissionHomeContext) {
	return {
		roomOffer: (
			project: string,
			host: string,
			q: typeof RoomEventOffer.Type,
			verifierKey: Parameters<typeof admitRoomOffer>[5],
			now: number,
		) =>
			ctx.boundWrite(
				project,
				(tx) => admitRoomOffer(tx, project, host, q, now, verifierKey),
				forbidden,
			),
		events: (scope: string, op: string, args: Record<string, unknown>) =>
			EVENT_HOME_OPS.has(op) || op === "event_report_record"
				? Clock.currentTimeMillis.pipe(
						Effect.flatMap((now) =>
							ctx.boundWrite(
								scope,
								(tx) =>
									op === "event_report_record"
										? recordAgentReport(tx, scope, args, now)
										: op === "event_rule_remove"
											? removeEventRule(tx, scope, args, now)
											: eventHomeOp(tx, scope, op, args, now),
								eventRefusal,
							),
						),
					)
				: Effect.fail(new HostCallError({ code: "unsupported", message: op })),
		roomWakes: (
			project: string,
			host: string,
			ack?: { batch: string; thread: string; generation: number },
		) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					ctx.boundWrite(project, (tx) => roomWakes(tx, project, host, now, ack), forbidden),
				),
			),
		roomCards: (project: string, host: string, after: string, now: number) =>
			ctx.boundWrite(
				project,
				(tx) => openCarrierDecisions(tx, project, host, after, now),
				forbidden,
			),
	};
}
