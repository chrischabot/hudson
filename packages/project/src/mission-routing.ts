import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { WorkerContract } from "@hudson/protocol/executive";
import { HostId, ThreadId, Ulid } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MissionDelivery = Schema.Struct({
	key: Schema.String,
	missionId: Ulid,
	generation: Schema.Int.check(Schema.isGreaterThan(0)),
	kind: Schema.Literals([
		"dispatch",
		"launch",
		"wake",
		"abort",
		"input",
		"settlement",
		"briefing",
		"handoff",
		"incident",
	]),
	threadId: ThreadId,
	hostId: HostId,
	epoch: Schema.Int.check(Schema.isGreaterThan(0)),
	payload: Schema.Record(Schema.String, Schema.Json),
	digest: Schema.String,
});
export type MissionDelivery = typeof MissionDelivery.Type;
const authorizedBriefing = `(EXISTS(SELECT 1 FROM executive_principals e JOIN mission_outbox h ON h.mission_id=m.id AND h.kind='handoff' AND json_extract(h.payload_json,'$.requester')=e.thread_id AND json_extract(h.payload_json,'$.requesterGeneration')=e.generation WHERE e.active=1 AND e.role IN ('manager','chief') AND e.thread_id=m.principal_binding AND e.thread_id=o.target_thread_id AND e.generation=json_extract(o.payload_json,'$.seatGeneration') AND EXISTS(SELECT 1 FROM json_each(e.audience) r,json_each(o.payload_json,'$.packet.audience') a WHERE r.value<>'owner' AND a.value IN ('*',r.value))) OR (m.principal_binding=m.ops_thread_id AND EXISTS(SELECT 1 FROM executive_direct_runs d WHERE d.mission=m.id AND d.state='mission') AND EXISTS(SELECT 1 FROM executive_principals e WHERE e.active=1 AND e.role IN ('manager','chief') AND e.thread_id=o.target_thread_id AND e.generation=json_extract(o.payload_json,'$.seatGeneration') AND e.activated_ms<=m.created_ms AND EXISTS(SELECT 1 FROM json_each(e.audience) r,json_each(o.payload_json,'$.packet.audience') a WHERE r.value<>'owner' AND a.value IN ('*',r.value)))))`;
export function drainMissionOutbox<E>(
	db: SqliteConnection,
	send: (delivery: MissionDelivery) => Effect.Effect<boolean, E>,
	destination?: string,
) {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const lease = yield* mintUuidv7;
		const rows = yield* db.writeImmediate((tx) => {
			const kind = tx.get<{ value: string }>(
				"SELECT value FROM schema_meta WHERE key='schema_kind'",
			)?.value;
			let suspended = false;
			if (kind === "project") {
				const meta = tx.get<{ status: string }>("SELECT status FROM project_meta LIMIT 1");
				suspended = meta?.status === "paused" || meta?.status === "archived";
				if (!meta || ["moved", "migrating", "released", "deleted"].includes(meta.status)) return [];
			} else if (
				kind !== "account" ||
				!tx.get("SELECT 1 FROM account_meta WHERE status='active' LIMIT 1")
			)
				return [];
			const obsoleteSeat = `(NOT EXISTS(SELECT 1 FROM executive_principals o WHERE o.thread_id=h.target_thread_id AND o.generation=json_extract(h.payload_json,'$.seatGeneration') AND o.active=1) OR NOT EXISTS(SELECT 1 FROM executive_principals f WHERE f.thread_id=json_extract(h.payload_json,'$.requester') AND f.generation=json_extract(h.payload_json,'$.requesterGeneration') AND f.active=1))`;
			tx.run(
				`UPDATE missions SET state='cancelled',revision=revision+1,updated_ms=? WHERE current=1 AND state='reserved' AND EXISTS(SELECT 1 FROM mission_outbox h WHERE h.mission_id=missions.id AND h.generation=missions.generation AND h.kind='handoff' AND h.state IN ('ready','leased') AND ${obsoleteSeat})`,
				now,
			);
			tx.run(
				`UPDATE mission_outbox AS h SET state='obsolete',lease_id=NULL,lease_until_ms=0 WHERE state IN ('ready','leased') AND ((h.kind IN ('handoff','briefing') AND NOT EXISTS(SELECT 1 FROM executive_principals p WHERE p.thread_id=h.target_thread_id AND p.generation=json_extract(h.payload_json,'$.seatGeneration') AND p.active=1)) OR (h.kind IN ('handoff','dispatch') AND EXISTS(SELECT 1 FROM missions m WHERE m.id=h.mission_id AND m.generation=h.generation AND m.state='cancelled')))`,
			);
			const result = tx.all<{
				event_key: string;
				mission_id: string;
				generation: number;
				kind: string;
				target_thread_id: string;
				payload_json: string;
				digest: string;
				host_id: string;
				epoch: number;
			}>(
				`SELECT o.*,p.host_id,p.epoch FROM mission_outbox o JOIN missions m ON m.id=o.mission_id AND m.generation=o.generation JOIN mission_placements p ON p.thread_id=o.target_thread_id
 WHERE m.current=1 AND NOT EXISTS(SELECT 1 FROM work_asks a WHERE a.starts=m.id AND a.state='open') AND (? IS NULL OR p.host_id=?) AND (o.kind!='briefing' OR (${authorizedBriefing} AND ?=0 AND ? >= coalesce((SELECT max(expires_ms) FROM executive_presence),0) AND ? >= coalesce((SELECT started_ms+(SELECT question_ms FROM executive_room_settings WHERE id=1) FROM executive_question_window WHERE id=1),0))) AND (?=0 OR o.kind NOT IN ('dispatch','launch','handoff')) AND ((o.state='ready' AND o.due_ms<=?) OR (o.state='leased' AND o.lease_until_ms<=?))
 ORDER BY o.due_ms,o.event_key LIMIT 16`,
				destination ?? null,
				destination ?? null,
				Number(suspended),
				now,
				now,
				Number(suspended),
				now,
				now,
			);
			for (const row of result)
				tx.run(
					"UPDATE mission_outbox SET state='leased',lease_id=?,lease_until_ms=?,attempts=attempts+1 WHERE event_key=?",
					lease,
					now + 30000,
					row.event_key,
				);
			return result;
		});
		yield* Effect.forEach(
			rows,
			(row) =>
				Effect.gen(function* () {
					const delivery = Schema.decodeUnknownSync(MissionDelivery)({
						key: row.event_key,
						missionId: row.mission_id,
						generation: row.generation,
						kind: row.kind,
						threadId: row.target_thread_id,
						hostId: row.host_id,
						epoch: row.epoch,
						payload: JSON.parse(row.payload_json),
						digest: row.digest,
					});
					const success = yield* send(delivery).pipe(Effect.orElseSucceed(() => false));
					const end = yield* Clock.currentTimeMillis;
					yield* db.writeImmediate((tx) => {
						const result = tx.run(
							"UPDATE mission_outbox SET state=?,lease_id=NULL,lease_until_ms=0,due_ms=?+min(10000,100*(1<<min(attempts,7))) WHERE event_key=? AND state='leased' AND lease_id=?",
							success ? "acked" : "ready",
							end,
							row.event_key,
							lease,
						);
						if (!success && result.changes && row.kind === "incident") {
							const mission = tx.get<{ ops_thread_id: string }>(
								"SELECT ops_thread_id FROM missions WHERE id=? AND generation=? AND current=1",
								row.mission_id,
								row.generation,
							);
							if (mission && mission.ops_thread_id !== row.target_thread_id)
								tx.run(
									"INSERT OR IGNORE INTO mission_outbox(event_key,mission_id,generation,kind,target_thread_id,payload_json,digest,state,due_ms) VALUES(?,?,?,'incident',?,?,?,'ready',?)",
									`${row.event_key}:ops`,
									row.mission_id,
									row.generation,
									mission.ops_thread_id,
									row.payload_json,
									row.digest,
									end,
								);
						}
						if (success && result.changes && row.kind === "handoff") {
							const handoff = delivery.payload;
							const mission = tx.get<{ brief_json: string; mission_thread_id: string }>(
								"SELECT brief_json,mission_thread_id FROM missions WHERE id=? AND generation=? AND current=1 AND state='reserved'",
								row.mission_id,
								row.generation,
							);
							if (!mission) return;
							const valid = tx.get(
								"SELECT 1 FROM executive_principals o,executive_principals f WHERE o.active=1 AND o.role='ops' AND o.thread_id=? AND o.generation=? AND f.active=1 AND f.role IN ('chief','manager') AND f.thread_id=? AND f.generation=?",
								row.target_thread_id,
								Number(handoff.seatGeneration),
								String(handoff.requester),
								Number(handoff.requesterGeneration),
							);
							if (!valid) {
								tx.run(
									"UPDATE missions SET state='cancelled',revision=revision+1,updated_ms=? WHERE id=? AND generation=?",
									end,
									row.mission_id,
									row.generation,
								);
								return;
							}
							const cmd = JSON.parse(mission.brief_json);
							tx.run(
								"INSERT INTO mission_outbox(event_key,mission_id,generation,kind,target_thread_id,payload_json,digest,state,due_ms) VALUES(?,?,?,'dispatch',?,?,?,'ready',?) ON CONFLICT DO NOTHING",
								canonicalJson([row.mission_id, row.generation, "dispatch", cmd.causeKey]),
								row.mission_id,
								row.generation,
								mission.mission_thread_id,
								mission.brief_json,
								sha256Hex(mission.brief_json),
								end,
							);
						}
					});
				}),
			{ concurrency: 4 },
		);
	});
}
export function advanceMissionPlacement(
	db: SqliteConnection,
	threadId: string,
	from: string,
	epoch: number,
	to: string,
	homeHostId: string,
) {
	return Clock.currentTimeMillis.pipe(
		Effect.flatMap((now) =>
			db.writeImmediate((tx) => {
				const project = !!tx.get(
					"SELECT 1 FROM schema_meta WHERE key='schema_kind' AND value='project'",
				);
				if (
					!tx.get(
						project
							? "SELECT 1 FROM project_meta WHERE home_host_id=? AND status NOT IN ('migrating','released','moved','deleted')"
							: "SELECT 1 FROM account_meta WHERE chief_host_id=?",
						homeHostId,
					)
				)
					return false;
				const current = tx.get<{ host_id: string; epoch: number }>(
					"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
					threadId,
				);
				if (current?.host_id === to && current.epoch === epoch + 1) return true;
				if (
					tx.get(
						"SELECT 1 FROM seat_changes c LEFT JOIN executive_principals p ON p.scope=c.scope AND p.seat_id=c.seat WHERE c.thread=? OR p.thread_id=? LIMIT 1",
						threadId,
						threadId,
					)
				)
					return false;
				if (
					!tx.run(
						"UPDATE mission_placements SET host_id=?,epoch=epoch+1 WHERE thread_id=? AND host_id=? AND epoch=?",
						to,
						threadId,
						from,
						epoch,
					).changes
				)
					return false;
				if (project)
					tx.run(
						"UPDATE staff_seats SET host_id=?,version=version+1,updated_at=? WHERE thread_id=? AND host_id=?",
						to,
						now,
						threadId,
						from,
					);
				for (const row of tx.all<{ event_key: string; payload_json: string; digest: string }>(
					"SELECT event_key,payload_json,digest FROM mission_outbox WHERE kind='launch' AND target_thread_id=? AND state IN ('ready','leased') AND json_type(payload_json,'$.contract.standingSeat')='object'",
					threadId,
				)) {
					const payload = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
						JSON.parse(row.payload_json),
					);
					const old = Schema.decodeUnknownSync(WorkerContract)(payload.contract);
					if (!old.standingSeat) continue;
					const contract = {
						...old,
						targetHostId: to,
						epoch: epoch + 1,
						standingSeat: { ...old.standingSeat, hostId: to, epoch: epoch + 1 },
					};
					const json = canonicalJson({
						...payload,
						contract,
						reservationDigest: payload.reservationDigest ?? row.digest,
					});
					tx.run(
						"UPDATE mission_outbox SET payload_json=?,digest=?,state='ready',due_ms=0,lease_id=NULL,lease_until_ms=0 WHERE event_key=?",
						json,
						sha256Hex(json),
						row.event_key,
					);
				}
				tx.run(
					"UPDATE barrier_members SET expected_epoch=?,target_host_id=? WHERE child_thread_id=? AND expected_epoch=? AND terminal_state IS NULL",
					epoch + 1,
					to,
					threadId,
					epoch,
				);
				tx.run(
					"UPDATE mission_outbox SET state='ready',due_ms=0,lease_id=NULL,lease_until_ms=0 WHERE target_thread_id=? AND state='leased'",
					threadId,
				);
				return true;
			}),
		),
	);
}
