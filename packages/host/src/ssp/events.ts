import { ScheduleSpecSchema } from "@hudson/events/schedule";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { DEFAULT_EVENT_POLL_LIMIT } from "../uplink.ts";
import { contracted, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";
import { makeEventSourceHandlers } from "./event-sources.ts";

const OWNER_SCHEDULE_PAGE = 50;

interface ScheduleRow {
	readonly schedule_id: string;
	readonly owner_kind: string;
	readonly owner_id: string;
	readonly job_name: string;
	readonly spec_json: string;
	readonly timezone: string;
	readonly enabled: number;
	readonly disabled_reason: string | null;
	readonly next_due_ms: number | null;
	readonly payload_json: string;
}

export const makeEventsHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, scheduler, store } = deps;
	const scheduleList: SspHandler = () =>
		Effect.gen(function* () {
			const rows = yield* store
				.read((tx) =>
					tx.all<Record<string, unknown>>("SELECT * FROM host_schedules ORDER BY updated_ms DESC"),
				)
				.pipe(Effect.mapError(mapStoreErr));
			return { schedules: rows };
		});
	const scheduleCreate: SspHandler = contracted(({ params, nowMs }) =>
		Effect.gen(function* () {
			const create = params as SspParams<"schedule.create">;
			const scheduleId = create.scheduleId ?? `sch_${generateDaemonUlid(nowMs)}`;
			const row = yield* scheduler
				.registerSchedule({
					scheduleId,
					ownerKind: create.ownerKind ?? "thread",
					ownerId: create.ownerId ?? create.threadId ?? identity.hostId,
					jobName: create.jobName ?? "wake",
					spec: create.spec,
					...(create.timezone !== undefined ? { timezone: create.timezone } : {}),
					...(create.exact !== undefined ? { exact: create.exact } : {}),
					payload:
						create.payload ?? (create.threadId !== undefined ? { threadId: create.threadId } : {}),
				})
				.pipe(Effect.mapError(mapStoreErr));
			return { scheduleId: row.schedule_id, schedule: row };
		}),
	);
	const scheduleRemove: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			const { scheduleId } = params as SspParams<"schedule.delete">;
			const deleted = yield* store
				.write(
					(tx) =>
						tx.run("DELETE FROM host_schedules WHERE schedule_id = ?", scheduleId).changes > 0,
				)
				.pipe(Effect.mapError(mapStoreErr));
			return { scheduleId, deleted };
		}),
	);
	const readSchedule = (scheduleId: string, owner?: { kind: string; id: string }) =>
		store
			.read((tx) =>
				tx.get<ScheduleRow>(
					owner
						? "SELECT * FROM host_schedules WHERE schedule_id = ? AND owner_kind = ? AND owner_id = ?"
						: "SELECT * FROM host_schedules WHERE schedule_id = ?",
					scheduleId,
					...(owner ? [owner.kind, owner.id] : []),
				),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((row) =>
					row
						? Effect.succeed(row)
						: Effect.fail(
								new HostCallError({
									code: "not_found",
									message: `Schedule ${scheduleId} not found`,
								}),
							),
				),
			);
	const resumeSchedule = (row: ScheduleRow) =>
		Effect.gen(function* () {
			const { exact, ...spec } = asRecord(JSON.parse(row.spec_json));
			const decoded = yield* Schema.decodeUnknownEffect(ScheduleSpecSchema)(spec).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "incompatible",
							message: `Schedule ${row.schedule_id} has an unreadable spec`,
						}),
				),
			);
			return yield* scheduler
				.registerSchedule({
					scheduleId: row.schedule_id,
					ownerKind: row.owner_kind,
					ownerId: row.owner_id,
					jobName: row.job_name,
					spec: decoded,
					timezone: row.timezone,
					exact: exact === true,
					payload: JSON.parse(row.payload_json) as unknown,
				})
				.pipe(Effect.mapError(mapStoreErr));
		});
	const ownerScheduleList: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			const { target, after } = params as SspParams<"events.schedules.list">;
			const rows = yield* store
				.read((tx) =>
					tx.all<ScheduleRow>(
						"SELECT * FROM host_schedules WHERE owner_kind = ? AND owner_id = ? AND schedule_id > ? ORDER BY schedule_id LIMIT ?",
						target.kind,
						target.id,
						after ?? "",
						OWNER_SCHEDULE_PAGE + 1,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			const page = rows.slice(0, OWNER_SCHEDULE_PAGE);
			return {
				rows: page.map((row) => {
					const { exact: _exact, ...schedule } = asRecord(JSON.parse(row.spec_json));
					return {
						id: row.schedule_id,
						name: row.job_name,
						creator: row.owner_id,
						state: row.enabled === 1 ? "active" : (row.disabled_reason ?? "disabled"),
						schedule,
						timezone: row.timezone,
						...(row.next_due_ms !== null ? { nextAt: row.next_due_ms } : {}),
					};
				}),
				...(rows.length > OWNER_SCHEDULE_PAGE ? { next: page.at(-1)?.schedule_id } : {}),
			};
		}),
	);
	const ownerScheduleControl: SspHandler = contracted(({ params, nowMs }) =>
		Effect.gen(function* () {
			const { target, scheduleId, control } = params as SspParams<"events.schedules.control">;
			const row = yield* readSchedule(scheduleId, target);
			const state =
				control === "pause"
					? yield* scheduler
							.disableSchedule(scheduleId, "paused")
							.pipe(Effect.mapError(mapStoreErr), Effect.as("paused"))
					: control === "resume"
						? yield* resumeSchedule(row).pipe(
								Effect.map((resumed) =>
									resumed.enabled === 1 ? "active" : (resumed.disabled_reason ?? "disabled"),
								),
							)
						: yield* store
								.write((tx) =>
									tx.run("DELETE FROM host_schedules WHERE schedule_id = ?", scheduleId),
								)
								.pipe(Effect.mapError(mapStoreErr), Effect.as("removed"));
			return {
				receipt: { status: "applied", seq: Math.max(1, nowMs), result: { scheduleId, state } },
			};
		}),
	);
	const eventsPoll: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			if (deps.edgeUplink) {
				const limit = (params as SspParams<"events.poll">).limit ?? DEFAULT_EVENT_POLL_LIMIT;
				return yield* deps.edgeUplink
					.pollAndAdmitEvents({ limit })
					.pipe(Effect.mapError(mapStoreErr));
			}
			return { polled: 0, opened: 0, admitted: 0, acked: 0, failed: [] };
		}),
	);
	return {
		"schedule.list": contracted(scheduleList),
		"events.schedules.list": ownerScheduleList,
		"schedule.create": scheduleCreate,
		"schedule.update": scheduleCreate,
		"schedule.pause": contracted(({ params }) =>
			Effect.gen(function* () {
				const { scheduleId, reason } = params as SspParams<"schedule.pause">;
				yield* readSchedule(scheduleId);
				yield* scheduler
					.disableSchedule(scheduleId, reason ?? "paused")
					.pipe(Effect.mapError(mapStoreErr));
				return { scheduleId, enabled: false };
			}),
		),
		"schedule.resume": contracted(({ params }) =>
			Effect.gen(function* () {
				const { scheduleId } = params as SspParams<"schedule.resume">;
				const resumed = yield* resumeSchedule(yield* readSchedule(scheduleId));
				return { scheduleId, enabled: resumed.enabled === 1, schedule: resumed };
			}),
		),
		"schedule.delete": scheduleRemove,
		"events.schedules.control": ownerScheduleControl,
		...makeEventSourceHandlers(deps),
		"events.poll": eventsPoll,
		"events.retry": eventsPoll,
	};
};
