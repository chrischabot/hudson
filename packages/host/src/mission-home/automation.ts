import { encodeUlidAt } from "@hudson/channels/profiles";
import { claimWatch, recordScan } from "@hudson/project/domain-watches";
import { executiveWakeTick } from "@hudson/project/executive-room";
import { claimLecture, prepareLecture, settleLecture } from "@hudson/project/lecture-reservations";
import { MEMORY_UNDO_WINDOW_MS } from "@hudson/project/memory-dream";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { PreparedConnector } from "@hudson/protocol/executive-connectors";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { expireDirect } from "../executive-ops.ts";
import { homeReceipts } from "./constants.ts";
import type { MissionHomeContext } from "./context.ts";
import { homeEpochOf, readTx, writeTx } from "./support.ts";
import type { MissionHomeApply } from "./types.ts";

function lapsedBoundary(
	tx: SqliteReadSyncTx,
	project: string,
	now: number,
	lapsedThrough: Map<string, number>,
) {
	const since = lapsedThrough.get(project) ?? now;
	lapsedThrough.set(project, now);
	const tables = new Set(
		tx
			.all<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mem_undo_delta','executive_presence','executive_question_window','executive_room_settings')",
			)
			.map((t) => t.name),
	);
	const within = (sql: string, shift = 0) => !!tx.get(`${sql} LIMIT 1`, since - shift, now - shift);
	return (
		since < now &&
		((tables.has("mem_undo_delta") &&
			within(
				"SELECT 1 FROM mem_undo_delta WHERE reverted_at_revision IS NULL AND created_at>? AND created_at<=?",
				MEMORY_UNDO_WINDOW_MS,
			)) ||
			(tables.has("executive_presence") &&
				within("SELECT 1 FROM executive_presence WHERE expires_ms>? AND expires_ms<=?")) ||
			(tables.has("executive_question_window") &&
				tables.has("executive_room_settings") &&
				within(
					"SELECT 1 FROM executive_question_window q,executive_room_settings s WHERE s.id=1 AND q.started_ms+s.question_ms>? AND q.started_ms+s.question_ms<=?",
				)))
	);
}

function resumeApprovedConnector(
	ctx: MissionHomeContext,
	db: SqliteConnection,
	scope: string,
	clockNow: number,
) {
	return Effect.gen(function* () {
		const row = yield* writeTx(db, (tx) => {
			if (!ctx.boundHome(tx, scope)) return;
			const pending = tx.get<{
				action: string;
				effect_key: string;
				run: string;
				decision: string;
				thread_id: string;
				generation: number;
				host_id: string;
				epoch: number;
				role: "mission" | "ops";
			}>(
				"SELECT h.action,h.effect_key,e.run,d.id AS decision,p.thread_id,p.generation,p.role,l.host_id,l.epoch FROM held_connector_approvals h JOIN executive_effects e USING(scope,effect_key) JOIN executive_direct_runs r ON r.id=e.run JOIN decisions d ON d.id=h.decision JOIN executive_principals p ON p.scope=h.scope AND p.thread_id=json_extract(d.effect_approval,'$.terms.thread') AND p.active=1 AND p.generation=json_extract(d.effect_approval,'$.terms.generation') JOIN mission_placements l ON l.thread_id=p.thread_id JOIN executive_capabilities c ON c.scope=e.scope AND c.effect_key=e.effect_key AND c.revoked=0 WHERE h.scope=? AND e.state='held' AND d.state='answered' AND d.answered_option='Approve' AND p.thread_id=CASE r.state WHEN 'direct' THEN r.thread WHEN 'mission' THEN r.mission_thread END AND c.expires_ms>? AND h.retry_ms<=? ORDER BY h.retry_ms,d.answered_at LIMIT 1",
				scope,
				clockNow,
				clockNow,
			);
			if (!pending) return;
			tx.run(
				"UPDATE held_connector_approvals SET retry_ms=? WHERE scope=? AND effect_key=?",
				clockNow + 5000,
				scope,
				pending.effect_key,
			);
			const op = pending.role === "ops" ? "fast_path" : "mission_effect";
			const grant = ctx.actorClaims(tx, scope, pending.thread_id, pending.role, op, {
				hostId: pending.host_id,
				epoch: pending.epoch,
			});
			return { ...pending, op, grant };
		});
		if (!row) return;
		const { op, grant } = row;
		const result = yield* ctx.direct(
			db,
			grant,
			op,
			{ run: row.run, effectKey: row.effect_key, action: JSON.parse(row.action) },
			row.decision,
		);
		if (homeReceipts.hasSubscribers)
			homeReceipts.publish({
				scope,
				requestId: row.decision,
				subject: row.decision,
				op,
				status: "applied",
				digest: sha256Hex(JSON.stringify(result)),
			});
	});
}

const FIRST_CHECK_MS = 5_000;
const SLOWEST_CHECK_MS = 3_600_000;

// invariant(mission-control-05): an approved action whose answer was lost is looked up at its destination until that service says what happened. Looking never repeats the action, and no answer stays “checking”.
function confirmUnknownEffect(
	ctx: MissionHomeContext,
	apply: MissionHomeApply,
	db: SqliteConnection,
	scope: string,
	now: number,
) {
	return Effect.gen(function* () {
		const row = yield* writeTx(db, (tx) => {
			if (!ctx.boundHome(tx, scope)) return;
			const waiting = tx.get<{ effect_key: string; domain: string; answered_at: number }>(
				"SELECT h.effect_key,c.domain,d.answered_at FROM held_connector_approvals h JOIN executive_effects e USING(scope,effect_key) JOIN connector_effect_routes c USING(scope,effect_key) JOIN decisions d ON d.id=h.decision WHERE h.scope=? AND e.state='unknown' AND d.state='answered' AND h.retry_ms<=? ORDER BY h.retry_ms LIMIT 1",
				scope,
				now,
			);
			if (!waiting) return;
			const age = now - waiting.answered_at;
			tx.run(
				"UPDATE held_connector_approvals SET retry_ms=? WHERE scope=? AND effect_key=?",
				now + Math.min(SLOWEST_CHECK_MS, Math.max(FIRST_CHECK_MS, age)),
				scope,
				waiting.effect_key,
			);
			return waiting;
		});
		if (!row) return;
		yield* apply({
			projectId: scope,
			owner: true,
			op: "connector_reconcile",
			args: { domain: row.domain, effectKey: row.effect_key },
			requestId: `reconcile:${row.effect_key}:${now}`,
		}).pipe(Effect.ignore);
	});
}

function reserveLecture(
	ctx: MissionHomeContext,
	apply: MissionHomeApply,
	db: SqliteConnection,
	scope: string,
	now: number,
) {
	return Effect.gen(function* () {
		if (!ctx.connectors) return;
		const job = yield* writeTx(db, (tx) =>
			ctx.boundHome(tx, scope) ? claimLecture(tx, scope, now) : undefined,
		);
		if (!job) return;
		const settle = (state: string) =>
			writeTx(db, (tx) => {
				if (ctx.boundHome(tx, scope)) settleLecture(tx, scope, job, state, now);
			});
		const c = job.consent;
		const attempted = readTx(db, (tx) =>
			tx.get<{ state: string }>(
				"SELECT state FROM executive_effects WHERE scope=? AND effect_key=? AND state IN ('unknown','committed','failed')",
				scope,
				job.effect_key,
			),
		);
		if (job.state === "unknown" || job.state === "executing") {
			const prior = yield* attempted;
			if (prior) {
				const receipt =
					prior.state === "unknown"
						? yield* apply({
								projectId: scope,
								owner: true,
								op: "connector_reconcile",
								args: { domain: "lectures", effectKey: job.effect_key },
								requestId: `reconcile:${job.effect_key}:${now}`,
							})
						: undefined;
				return yield* settle(
					receipt?.status === "applied" &&
						Schema.is(Schema.Struct({ state: Schema.Literal("committed") }))(receipt.result)
						? "committed"
						: prior.state,
				);
			}
		}
		const prepared = yield* ctx.connectors.prepare(
			scope,
			{
				domain: "lectures",
				operation: "rsvp",
				target: job.item,
				body: c.body,
				recipients: c.recipients,
			},
			["owner"],
		);
		if (prepared.state !== "prepared") return yield* settle(prepared.state);
		const quote = Schema.decodeUnknownSync(PreparedConnector)(prepared.quote);
		const calendar = yield* ctx.connectors.read(
			scope,
			{
				domain: "calendar",
				query: canonicalJson({ lecture: job.item, revision: quote.revision }),
				limit: 16,
			},
			["owner"],
		);
		if (calendar.state === "unavailable") return yield* settle("unavailable");
		const slots = Schema.decodeUnknownOption(
			Schema.Array(Schema.Struct({ attributes: Schema.Struct({ conflict: Schema.Boolean }) })),
		)(calendar.records);
		const free =
			calendar.state === "ready" &&
			!calendar.next &&
			slots._tag === "Some" &&
			slots.value.every((row) => !row.attributes.conflict);
		const pending = yield* writeTx(db, (tx) => {
			const homeEpoch = homeEpochOf(tx, scope);
			if (!ctx.boundHome(tx, scope) || homeEpoch === undefined) return;
			return prepareLecture(tx, scope, homeEpoch, job, quote, free, now, () => encodeUlidAt(now));
		});
		if (!pending) return;
		const { run, action, effectKey, ops } = pending;
		const grant = {
			...(yield* readTx(db, (tx) =>
				ctx.actorClaims(tx, scope, c.thread, "ops", "fast_path", {
					hostId: ops.hostId,
					epoch: ops.epoch,
				}),
			)),
			allowedOps: ["fast_path", "fast_path_finish"],
		};
		const result = yield* ctx.direct(db, grant, "fast_path", { run, action, effectKey }, effectKey);
		yield* settle("state" in result ? String(result.state) : ((yield* attempted)?.state ?? "held"));
		yield* ctx.direct(db, grant, "fast_path_finish", { run }, run);
	});
}

export function makeAutomationOps(ctx: MissionHomeContext, apply: MissionHomeApply) {
	return {
		expire: (project: string, now: number) =>
			Effect.gen(function* () {
				const lapsed = yield* ctx
					.useDb(project, (db) =>
						readTx(db, (tx) => lapsedBoundary(tx, project, now, ctx.lapsedThrough)),
					)
					.pipe(Effect.orElseSucceed(() => false));
				if (lapsed) yield* PubSub.publish(ctx.changes, project);
				const due = yield* ctx.boundWrite(project, (tx) => {
					expireDirect(tx, project, now);
					executiveWakeTick(tx, project, now);
					return tx.all<{ id: string; mission_id: string; generation: number; run: string | null }>(
						"SELECT b.id,b.mission_id,b.generation,NULL AS run FROM barriers b JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE m.current=1 AND b.state='waiting' AND b.deadline_ms<=? UNION ALL SELECT b.id,b.mission_id,b.generation,bm.child_run_id FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE m.current=1 AND bm.terminal_state IS NULL AND bm.deadline_ms<=? LIMIT 32",
						now,
						now,
					);
				});
				for (const b of due)
					yield* apply({
						projectId: project,
						op: "mission_timeout",
						args: {
							missionId: b.mission_id,
							generation: b.generation,
							barrierId: b.id,
							...(b.run ? { childRunId: b.run } : {}),
						},
						owner: true,
						requestId: `timeout:${b.id}${b.run ? `:${b.run}` : ""}`,
					});
			}),
		scan: (project: string, now: number) =>
			ctx.useDb(project, (db) =>
				Effect.gen(function* () {
					yield* resumeApprovedConnector(ctx, db, project, now);
					yield* confirmUnknownEffect(ctx, apply, db, project, now);
					yield* reserveLecture(ctx, apply, db, project, now);
					const w = yield* writeTx(db, (tx) =>
						ctx.boundHome(tx, project) ? claimWatch(tx, now) : undefined,
					);
					if (!w) return;
					const page =
						w.pending ??
						(ctx.connectors
							? yield* ctx.connectors.read(
									project,
									{ ...w.spec.read, ...(w.cursor ? { after: w.cursor } : {}) },
									w.audience,
								)
							: { state: "unavailable", reason: "Configure the domain connector service." });
					const context: {
						domain: string;
						id: string;
						revision: string;
						title: string;
						evidence: string;
					}[] = [];
					if (ctx.connectors && page.state === "ready")
						for (const read of w.spec.contextReads ?? []) {
							const observed = yield* ctx.connectors.read(
								project,
								{ ...read, limit: 1 },
								w.audience,
							);
							const rows = Schema.decodeUnknownOption(
								Schema.Array(
									Schema.Struct({
										id: Schema.String,
										revision: Schema.String,
										title: Schema.String,
										evidence: Schema.String,
									}),
								),
							)(observed.records);
							if (rows._tag === "Some" && rows.value[0])
								context.push({ ...rows.value[0], domain: read.domain });
						}
					yield* ctx.boundWrite(project, (tx) => {
						recordScan(
							tx,
							project,
							w.spec,
							w.slot,
							w.version,
							w.page,
							page,
							now,
							w.profile,
							context,
						);
						executiveWakeTick(tx, project, now);
					});
				}),
			),
	};
}
