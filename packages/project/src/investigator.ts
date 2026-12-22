import { MAX_ADAPTIVE_WAKE_INTERVAL_MS } from "@hudson/events/wake";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { HostId, NonNegativeInt, PositiveInt, ThreadId } from "@hudson/protocol/ids";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";
import { driveTargetWakeMachineSync, readWakeTargetStateSync } from "./wake-pace.ts";

const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Family = Schema.Literals(["pro", "vision"]);
const InvestigatorSchedule = Schema.Struct({
	id: Key,
	thread: ThreadId,
	sources: Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	firstMs: NonNegativeInt,
	intervalMs: Schema.Int.check(Schema.isBetween({ minimum: 60000, maximum: 366 * 86400000 })),
	family: Family,
});
export const InvestigatorWork = Schema.Struct({
	kind: Schema.Literals(["review_memory", "preference_conflict", "shared_preference"]),
	references: Schema.Array(Key),
	comparison: Schema.optionalKey(
		Schema.Array(Schema.Struct({ projectId: Key, entryId: Key, valueDigest: Key })),
	),
});
export const SharedPreference = Schema.Struct({
	projectId: Key,
	subject: Key,
	text: Key,
	reference: Key,
	confidence: Schema.Finite,
});
export const InvestigatorSlice = Schema.Struct({
	pass: Key,
	thread: ThreadId,
	host: HostId,
	epoch: PositiveInt,
	generation: PositiveInt,
	source: ThreadId,
	work: Schema.optionalKey(Schema.Array(InvestigatorWork)),
	cursor: NonNegativeInt,
	family: Family,
});
export const InvestigatorReceipt = Schema.Struct({
	pass: Key,
	cursor: NonNegativeInt,
	generation: PositiveInt,
	thread: ThreadId,
	epoch: PositiveInt,
	completed: Schema.Boolean,
});
export const investigatorDdl = [
	"CREATE TABLE IF NOT EXISTS investigator_schedules(id TEXT PRIMARY KEY,thread TEXT NOT NULL,generation INTEGER NOT NULL,spec TEXT NOT NULL,next_ms INTEGER NOT NULL,seat_id TEXT,version INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active') STRICT",
	"CREATE TABLE IF NOT EXISTS investigator_passes(id TEXT PRIMARY KEY,schedule TEXT NOT NULL REFERENCES investigator_schedules(id),thread TEXT NOT NULL,generation INTEGER NOT NULL,family TEXT NOT NULL,sources TEXT NOT NULL,cursor INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('running','done','failed','revoked')),due_ms INTEGER NOT NULL,slot_ms INTEGER NOT NULL,failed_cursor INTEGER,source_retries TEXT NOT NULL DEFAULT '{}',maintenance TEXT NOT NULL DEFAULT '[]',UNIQUE(schedule,slot_ms)) STRICT",
];
const statusFor: Record<string, string> = { pause: "paused", delete: "deleted", resume: "active" };
function dreamSeat(tx: SqliteSyncTx, scope: string, schedule: typeof InvestigatorSchedule.Type) {
	const seat = tx.get<{ generation: number; seat_id: string }>(
		"SELECT generation,seat_id FROM executive_principals WHERE scope=? AND role='dream' AND active=1 AND thread_id=?",
		scope,
		schedule.thread,
	);
	if (!seat || new Set(schedule.sources).size !== schedule.sources.length)
		throw new RefusalSignal("invalid_args");
	return seat;
}
export function configureInvestigator(tx: SqliteSyncTx, scope: string, args: unknown) {
	const mutation = Schema.decodeUnknownOption(
		Schema.Struct({
			action: Schema.Literals(["pause", "resume", "delete", "update"]),
			id: Key,
			expectedVersion: PositiveInt,
			schedule: Schema.optionalKey(InvestigatorSchedule),
		}),
	)(args);
	if (mutation._tag === "Some") {
		const m = mutation.value;
		const spec = m.action === "update" ? m.schedule : undefined;
		if (m.action === "update" && (!spec || spec.id !== m.id))
			throw new RefusalSignal("invalid_args");
		if (spec) dreamSeat(tx, scope, spec);
		const status = statusFor[m.action] ?? null;
		if (
			!tx.run(
				"UPDATE investigator_schedules SET version=version+1,status=coalesce(?,status),spec=coalesce(?,spec),seat_id=coalesce((SELECT seat_id FROM executive_principals WHERE thread_id=?3 AND role='dream' AND active=1),seat_id),generation=coalesce((SELECT generation FROM executive_principals WHERE thread_id=?3 AND role='dream' AND active=1),generation),thread=coalesce(?3,thread),next_ms=coalesce(?,next_ms) WHERE id=? AND version=? AND status<>'deleted'",
				status,
				spec ? canonicalJson(spec) : null,
				spec?.thread ?? null,
				spec?.firstMs ?? null,
				m.id,
				m.expectedVersion,
			).changes
		)
			throw new RefusalSignal("stale_revision");
		tx.run(
			"UPDATE investigator_passes SET state='revoked' WHERE schedule=? AND state='running'",
			m.id,
		);
		const nextStatus =
			status ??
			tx.get<{ status: string }>("SELECT status FROM investigator_schedules WHERE id=?", m.id)
				?.status;
		if (!nextStatus) throw new Error(`Missing investigator_schedules row for ${m.id}`);
		return {
			id: m.id,
			version: m.expectedVersion + 1,
			status: nextStatus,
		};
	}
	const input = Schema.decodeUnknownSync(InvestigatorSchedule)(args, { onExcessProperty: "error" });
	const seat = dreamSeat(tx, scope, input);
	const spec = canonicalJson(input);
	tx.run(
		"INSERT OR IGNORE INTO investigator_schedules(id,thread,generation,spec,next_ms,seat_id) VALUES(?,?,?,?,?,?)",
		input.id,
		input.thread,
		seat.generation,
		spec,
		input.firstMs,
		seat.seat_id,
	);
	const row = tx.get<{ version: number }>(
		"SELECT version FROM investigator_schedules WHERE id=? AND generation=? AND spec=? AND status<>'deleted'",
		input.id,
		seat.generation,
		spec,
	);
	if (!row) throw new RefusalSignal("idempotency_conflict");
	return { id: input.id, generation: seat.generation, version: row.version };
}
export function claimInvestigator(
	tx: SqliteSyncTx,
	scope: string,
	now: number,
	age: (pass: string) => readonly string[],
	preferences: readonly (typeof InvestigatorWork.Type)[] = [],
) {
	tx.run(
		"UPDATE investigator_schedules AS s SET version=version+1,(thread,generation,spec)=(SELECT p.thread_id,p.generation,json_set(s.spec,'$.thread',p.thread_id) FROM executive_principals p WHERE p.scope=?1 AND p.seat_id=s.seat_id AND p.active=1 AND p.role='dream' ORDER BY p.generation DESC LIMIT 1) WHERE status<>'deleted' AND NOT EXISTS(SELECT 1 FROM executive_principals p WHERE p.scope=?1 AND p.thread_id=s.thread AND p.generation=s.generation AND p.active=1 AND p.role='dream') AND EXISTS(SELECT 1 FROM executive_principals p WHERE p.scope=?1 AND p.seat_id=s.seat_id AND p.active=1 AND p.role='dream')",
		scope,
	);
	tx.run(
		"UPDATE investigator_passes SET state='failed' WHERE state='running' AND EXISTS(SELECT 1 FROM investigator_blocks b JOIN investigator_schedules s ON s.id=investigator_passes.schedule WHERE b.pass=investigator_passes.id AND s.next_ms<=?)",
		now,
	);
	tx.run(
		"UPDATE investigator_passes SET state='revoked' WHERE state='running' AND NOT EXISTS(SELECT 1 FROM executive_principals p WHERE p.scope=? AND p.active=1 AND p.role='dream' AND p.thread_id=investigator_passes.thread AND p.generation=investigator_passes.generation)",
		scope,
	);
	const schedules = tx.all<{
		id: string;
		thread: string;
		generation: number;
		spec: string;
		next_ms: number;
	}>(
		"SELECT s.* FROM investigator_schedules s JOIN executive_principals p ON p.thread_id=s.thread AND p.generation=s.generation WHERE p.scope=? AND p.active=1 AND p.role='dream' AND s.status='active' AND s.next_ms<=? AND NOT EXISTS(SELECT 1 FROM investigator_passes j WHERE j.thread=s.thread AND j.state='running' AND (j.schedule=s.id OR NOT EXISTS(SELECT 1 FROM investigator_blocks b WHERE b.pass=j.id))) ORDER BY s.next_ms,s.id LIMIT 1",
		scope,
		now,
	);
	for (const s of schedules) {
		const spec = Schema.decodeUnknownSync(InvestigatorSchedule)(JSON.parse(s.spec));
		const pass = sha256Hex(canonicalJson([scope, s.id, s.next_ms, s.generation]));
		const started = tx.run(
			"INSERT OR IGNORE INTO investigator_passes(id,schedule,thread,generation,family,sources,cursor,state,due_ms,slot_ms) VALUES(?,?,?,?,?,?,0,'running',?,?)",
			pass,
			s.id,
			s.thread,
			s.generation,
			spec.family,
			canonicalJson(spec.sources),
			now,
			s.next_ms,
		);
		if (started.changes) {
			const reviews = age(pass).filter((id) =>
				tx.get(
					"SELECT 1 FROM mem_entry e,json_each(e.audience) a WHERE e.id=? AND e.privacy='normal' AND (a.value='*' OR (a.value<>'owner' AND EXISTS(SELECT 1 FROM executive_principals p,json_each(p.audience) b WHERE p.role='dream' AND p.active=1 AND p.thread_id=? AND p.generation=? AND b.value=a.value)))",
					id,
					s.thread,
					s.generation,
				),
			);
			tx.run(
				"UPDATE investigator_passes SET maintenance=? WHERE id=?",
				canonicalJson([
					...reviews.map((id) => ({ kind: "review_memory", references: [id] })),
					...preferences,
				]),
				pass,
			);
		}
		const wakeState = readWakeTargetStateSync(tx, `investigator:${s.id}`, spec.intervalMs);
		const stepMs = Math.max(spec.intervalMs, wakeState.currentIntervalMs);
		tx.run(
			"UPDATE investigator_schedules SET next_ms=? WHERE id=?",
			s.next_ms + (Math.floor(Math.max(0, now - s.next_ms) / stepMs) + 1) * stepMs,
			s.id,
		);
	}
	const row = tx.get<{ pass: string; maintenance: string; cursor: number }>(
		"SELECT j.maintenance,j.id AS pass,j.cursor,j.thread,p.host_id AS host,p.epoch,j.generation,j.family,json_extract(j.sources,'$['||j.cursor||']') AS source FROM investigator_passes j JOIN mission_placements p ON p.thread_id=j.thread WHERE state='running' AND due_ms<=? ORDER BY slot_ms,id LIMIT 1",
		now,
	);
	if (!row) return;
	const slice = Schema.decodeUnknownSync(InvestigatorSlice)({
		...row,
		work: JSON.parse(row.maintenance),
	});
	tx.run("UPDATE investigator_passes SET due_ms=? WHERE id=?", now + 5000, slice.pass);
	return slice;
}
export function settleInvestigator(
	tx: SqliteSyncTx,
	scope: string,
	peer: string,
	q: typeof InvestigatorReceipt.Type,
	now: number,
) {
	const row = tx.get<{
		cursor: number;
		state: string;
		sources: string;
		source_retries: string;
		failed_cursor: number | null;
		schedule: string;
		maintenance: string;
	}>(
		"SELECT j.cursor,j.state,j.sources,j.source_retries,j.failed_cursor,j.schedule,j.maintenance FROM investigator_passes j JOIN mission_placements p ON j.thread=p.thread_id JOIN executive_principals s ON s.thread_id=j.thread AND s.generation=j.generation WHERE j.id=? AND j.generation=? AND j.thread=? AND p.host_id=? AND p.epoch=? AND s.active=1 AND s.scope=? AND s.role='dream'",
		q.pass,
		q.generation,
		q.thread,
		peer,
		q.epoch,
		scope,
	);
	if (!row || row.cursor < q.cursor) throw new RefusalSignal("stale_grant");
	if (row.cursor === q.cursor && row.state === "running") {
		const sources: string[] = JSON.parse(row.sources);
		const retries: Record<string, { attempts: number; due: number }> = JSON.parse(
			row.source_retries,
		);
		const pending = sources.slice(row.cursor + 1);
		const source = sources[row.cursor];
		if (source === undefined) {
			throw new Error(`Missing investigator source at cursor ${row.cursor}`);
		}
		const failures = { ...retries };
		if (q.completed && row.failed_cursor !== q.cursor) delete failures[source];
		else {
			const attempts = (retries[source]?.attempts ?? 0) + 1;
			failures[source] = {
				attempts,
				due: now + Math.min(3600000, 60000 * 2 ** Math.min(6, attempts - 1)),
			};
			pending.push(source);
		}
		pending.sort((a, b) => (failures[a]?.due ?? 0) - (failures[b]?.due ?? 0));
		const next = pending[0] && failures[pending[0]];
		tx.run("DELETE FROM investigator_blocks WHERE pass=?", q.pass);
		if (next && next.due > now)
			tx.run(
				"INSERT INTO investigator_blocks VALUES(?,?,?,?)",
				q.pass,
				next.attempts,
				"source_unavailable",
				next.due,
			);
		tx.run(
			"UPDATE investigator_passes SET sources=?,source_retries=?,cursor=cursor+1,state=?,due_ms=? WHERE id=?",
			canonicalJson([...sources.slice(0, row.cursor + 1), ...pending]),
			canonicalJson(failures),
			pending.length ? "running" : "done",
			next ? Math.max(now, next.due) : now,
			q.pass,
		);
		if (!pending.length) {
			const sched = tx.get<{ spec: string; next_ms: number }>(
				"SELECT spec, next_ms FROM investigator_schedules WHERE id=?",
				row.schedule,
			);
			if (sched) {
				const spec = Schema.decodeUnknownSync(InvestigatorSchedule)(JSON.parse(sched.spec));
				const wakeState = driveTargetWakeMachineSync(tx, {
					targetId: `investigator:${row.schedule}`,
					account: false,
					baseIntervalMs: Math.min(86_400_000, spec.intervalMs),
					maxIntervalMs:
						spec.intervalMs > MAX_ADAPTIVE_WAKE_INTERVAL_MS
							? Math.min(86_400_000, spec.intervalMs)
							: MAX_ADAPTIVE_WAKE_INTERVAL_MS,
					nowMs: now,
					outcome: {
						kind: "idle_tick",
						acted: !q.completed || row.maintenance !== "[]",
					},
				});
				const nextStepMs =
					spec.intervalMs > 86_400_000
						? spec.intervalMs
						: Math.max(spec.intervalMs, wakeState.currentIntervalMs);
				const nextDue = Math.max(sched.next_ms, now + nextStepMs);
				tx.run("UPDATE investigator_schedules SET next_ms=? WHERE id=?", nextDue, row.schedule);
			}
		}
	}
	return { accepted: true };
}
