import {
	claimInvestigator,
	type InvestigatorReceipt,
	type InvestigatorWork,
	settleInvestigator,
} from "@hudson/project/investigator";
import { hasForgottenSpan } from "@hudson/project/memory-commands";
import { ageHomeMemory, detectCrossProjectPreferences } from "@hudson/project/memory-dream";
import { activateMemoryMirrors } from "@hudson/project/memory-mirror";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SourceSpan } from "@hudson/protocol/executive";
import { AccountId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type ForgetBatch, scopedSourceQuery } from "../executive-history.ts";
import type { MissionHomeContext } from "./context.ts";
import { forbidden, homeEpochOf, readTx, unavailable, writeTx } from "./support.ts";
import type { DreamContextQuery, PublicationQuery } from "./types.ts";

export function makeDreamHomeOps(ctx: MissionHomeContext) {
	const projectPreferences = (project: string, account: string) =>
		ctx.boundRead(project, (tx) =>
			tx.get(
				"SELECT 1 FROM project_meta WHERE id=? AND account_id=? AND status='active'",
				project,
				account,
			)
				? tx
						.all<{ id: string; subject: string; text: string }>(
							"SELECT id,subject,text FROM mem_entry e WHERE scope=? AND category='preference' AND status='active' AND authority='owner' AND privacy='normal' AND EXISTS(SELECT 1 FROM json_each(e.audience) a WHERE a.value IN ('*',?)) ORDER BY id LIMIT 128",
							project,
							account,
						)
						.map((r) => ({
							projectId: project,
							reference: r.id,
							subject: sha256Hex(r.subject.trim().normalize("NFC").toLowerCase()),
							text: sha256Hex(r.text.trim().normalize("NFC")),
							confidence: 1,
						}))
				: [],
		);
	return {
		projectPreferences,
		syncForget: (
			project: string,
			target: string,
			deliver: (
				rows: typeof ForgetBatch.Type,
			) => Effect.Effect<Record<string, unknown>, import("../errors.ts").HostCallError>,
		) =>
			Effect.gen(function* () {
				const rows = yield* ctx.boundRead(project, (tx) =>
					tx.all<(typeof ForgetBatch.Type)[number]>(
						`SELECT t.thread_id AS threadId,t.entry_id AS entryId,t.start_byte AS start,t.end_byte AS end FROM mem_source_tombstones t WHERE t.source_home=? AND NOT EXISTS(SELECT 1 FROM executive_forget_receipts r WHERE r.host=? AND r.source_home=t.source_home AND r.thread_id=t.thread_id AND r.entry_id=t.entry_id AND r.start_byte=t.start_byte AND r.end_byte=t.end_byte) ORDER BY t.forgotten_ms,t.rowid LIMIT 32`,
						project,
						target,
					),
				);
				if (!rows.length) return false;
				const result = yield* deliver(rows);
				if (result.digest !== sha256Hex(canonicalJson(rows))) return yield* forbidden();
				yield* ctx.boundWrite(project, (tx) => {
					for (const row of rows)
						tx.run(
							"INSERT OR IGNORE INTO executive_forget_receipts VALUES(?,?,?,?,?,?)",
							target,
							project,
							row.threadId,
							row.entryId,
							row.start,
							row.end,
						);
				});
				return rows.length === 32;
			}),
		mask: (project: string, thread: string, spans: readonly (typeof SourceSpan.Type)[]) =>
			ctx.boundRead(
				project,
				(tx) => ({
					...ctx.readFence(tx, project, thread),
					blocked: [...spans.entries()]
						.filter(([, span]) => span.sourceHome !== project || hasForgottenSpan(tx, span))
						.map(([i]) => i),
				}),
				forbidden,
			),
		investigation: (project: string, now: number) =>
			ctx.useDb(project, (db) =>
				Effect.gen(function* () {
					const work: (typeof InvestigatorWork.Type)[] = [];
					if (Schema.is(AccountId)(project)) {
						const projects = yield* readTx(db, (tx) =>
							tx.all<{ project_id: string; home_host_id: string }>(
								"SELECT project_id,home_host_id FROM (SELECT project_id,home_host_id FROM account_directory WHERE status='active' UNION ALL SELECT json_extract(s.card,'$.projectId'),json_extract(s.card,'$.host') FROM executive_setups s WHERE s.state='active' AND json_extract(s.card,'$.accountId')=? AND NOT EXISTS(SELECT 1 FROM account_directory d WHERE d.project_id=json_extract(s.card,'$.projectId'))) WHERE EXISTS(SELECT 1 FROM investigator_schedules WHERE status='active' AND next_ms<=?) ORDER BY project_id",
								project,
								now,
							),
						);
						const rows = (yield* Effect.forEach(
							projects,
							(p) =>
								(p.home_host_id === ctx.issuer
									? projectPreferences(p.project_id, project)
									: ctx.transport.readPreferences(p.project_id, p.home_host_id, project)
								).pipe(Effect.catch(() => Effect.succeed([]))),
							{ concurrency: 4 },
						)).flat();
						const shared = new Set(detectCrossProjectPreferences(rows).map((r) => r.subject));
						for (const subject of new Set(rows.map((r) => r.subject))) {
							const candidates = rows.filter((r) => r.subject === subject);
							if (new Set(candidates.map((r) => r.projectId)).size > 1)
								work.push({
									kind: shared.has(subject) ? "shared_preference" : "preference_conflict",
									references: candidates.map((r) => r.reference),
									comparison: candidates.map((r) => ({
										projectId: r.projectId,
										entryId: r.reference,
										valueDigest: r.text,
									})),
								});
						}
					}
					return yield* writeTx(db, (tx) =>
						ctx.boundHome(tx, project)
							? claimInvestigator(
									tx,
									project,
									now,
									(passId) => ageHomeMemory(tx, { scope: project, passId, nowMs: now }).reviewIds,
									work,
								)
							: undefined,
					);
				}),
			),
		blockInvestigation: (
			project: string,
			work: { pass: string; cursor: number; family: string },
			now: number,
			reason = `model_unavailable:${work.family}`,
		) =>
			ctx.useDb(project, (db) =>
				writeTx(db, (tx) => {
					if (
						!ctx.boundHome(tx, project) ||
						!tx.get(
							"SELECT 1 FROM investigator_passes WHERE id=? AND state='running' AND cursor=?",
							work.pass,
							work.cursor,
						)
					)
						return;
					const attempts =
						(tx.get<{ attempts: number }>(
							"SELECT attempts FROM investigator_blocks WHERE pass=?",
							work.pass,
						)?.attempts ?? 0) + 1;
					const retry = now + Math.min(3600000, 60000 * 2 ** (attempts - 1));
					tx.run(
						"INSERT OR REPLACE INTO investigator_blocks VALUES(?,?,?,?)",
						work.pass,
						attempts,
						reason,
						retry,
					);
					tx.run(
						"UPDATE investigator_passes SET due_ms=min(?,(SELECT next_ms FROM investigator_schedules WHERE id=investigator_passes.schedule)) WHERE id=?",
						retry,
						work.pass,
					);
				}),
			),
		investigatorReceipt: (
			project: string,
			peer: string,
			q: typeof InvestigatorReceipt.Type,
			now: number,
		) => ctx.boundWrite(project, (tx) => settleInvestigator(tx, project, peer, q, now)),
		dreamContext: (project: string, host: string, q: DreamContextQuery) =>
			ctx.useDb(project, (db) =>
				Effect.gen(function* () {
					const authority = (tx: SqliteReadSyncTx) => {
						const seat = tx.get<{ generation: number }>(
							"SELECT s.generation FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.thread_id=? AND s.active=1 AND s.role='dream' AND p.host_id=? AND p.epoch=?",
							project,
							q.thread,
							host,
							q.epoch,
						);
						const epoch = homeEpochOf(tx, project);
						if (
							!seat ||
							!ctx.boundHome(tx, project) ||
							epoch === undefined ||
							q.readEpoch !== ctx.readFence(tx, project, q.thread).epoch
						)
							throw forbidden();
						return { generation: seat.generation, epoch };
					};
					const a = yield* readTx(db, authority, forbidden);
					const proofs: { span: typeof SourceSpan.Type; audience: readonly string[] }[] = [];
					for (const span of q.spans) {
						const [hit] = yield* scopedSourceQuery(
							ctx.store,
							db,
							ctx.ownerGrant(project, "history_read", a.epoch),
							"history_read",
							span,
							ctx.transport.remote,
						);
						if (!hit || canonicalJson(hit.span) !== canonicalJson(span)) return yield* forbidden();
						proofs.push(hit);
					}
					return yield* writeTx(
						db,
						(tx) => {
							if (authority(tx).generation !== a.generation) throw forbidden();
							const old = tx.get<{ token: string }>(
								"SELECT token FROM dream_contexts WHERE scope=? AND thread=?",
								project,
								q.thread,
							);
							if (q.phase === "begin") {
								if (old) {
									tx.run(
										"DELETE FROM investigator_context_assignments WHERE scope=? AND token=?",
										project,
										old.token,
									);
									tx.run(
										"DELETE FROM dream_reads WHERE scope=? AND thread_id=?",
										project,
										old.token,
									);
								}
								if (q.assignment) {
									if (
										!tx.get(
											"SELECT 1 FROM investigator_passes WHERE id=? AND cursor=? AND thread=? AND generation=? AND state='running'",
											q.assignment.pass,
											q.assignment.cursor,
											q.thread,
											a.generation,
										)
									)
										throw forbidden();
									tx.run(
										"INSERT INTO investigator_context_assignments VALUES(?,?,?,?)",
										project,
										q.token,
										q.assignment.pass,
										q.assignment.cursor,
									);
								}
								tx.run("DELETE FROM dream_reads WHERE scope=? AND thread_id=?", project, q.thread);
								tx.run(
									"INSERT OR REPLACE INTO dream_contexts VALUES(?,?,?,?,?,?,0)",
									project,
									q.thread,
									a.generation,
									q.instance,
									q.task,
									q.token,
								);
							} else if (
								!tx.get(
									"SELECT 1 FROM dream_contexts WHERE scope=? AND thread=? AND generation=? AND instance=? AND task=? AND token=? AND ready=0",
									project,
									q.thread,
									a.generation,
									q.instance,
									q.task,
									q.token,
								)
							)
								throw forbidden();
							for (const { span, audience } of proofs)
								tx.run(
									"INSERT OR IGNORE INTO dream_reads VALUES(?,?,?,?)",
									project,
									q.token,
									canonicalJson(span),
									canonicalJson(audience),
								);
							if (q.phase === "seal")
								tx.run(
									"UPDATE dream_contexts SET ready=1 WHERE scope=? AND thread=?",
									project,
									q.thread,
								);
							return { allowed: true };
						},
						forbidden,
					);
				}),
			),
		publication: (project: string, peer: string, q: PublicationQuery) =>
			ctx.useDb(project, (db) => {
				const work = writeTx(db, (tx) => {
					if (q.release) {
						tx.run(
							"DELETE FROM prompt_publications WHERE scope=? AND host=? AND thread=? AND instance=? AND token=?",
							project,
							peer,
							q.thread,
							q.instance,
							q.token,
						);
						return { allowed: true };
					}
					if (!ctx.boundHome(tx, project)) return { allowed: false };
					const placement = tx.get<{ host_id: string; epoch: number }>(
						"SELECT host_id,epoch FROM mission_placements WHERE thread_id=?",
						q.thread,
					);
					if (placement && (placement.host_id !== peer || placement.epoch !== q.epoch))
						return { allowed: false };
					const fence = ctx.readFence(tx, project, q.thread);
					if (fence.epoch !== q.readEpoch || fence.activatedMs !== q.activatedMs)
						return { allowed: false };
					tx.run(
						"INSERT OR IGNORE INTO prompt_publications VALUES(?,?,?,?,?,?)",
						project,
						peer,
						q.thread,
						q.instance,
						q.pid,
						q.token,
					);
					return { allowed: true };
				});
				return q.release ? work : ctx.underPublicationGate(project, work);
			}),
		configureMirrors: (scope: string, paths: unknown) =>
			ctx.withDb(scope, (db) =>
				Effect.gen(function* () {
					const files = yield* Schema.decodeUnknownEffect(
						Schema.Array(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,96}\.md$/u))).check(
							Schema.isMaxLength(32),
						),
					)(paths ?? []).pipe(Effect.mapError(forbidden));
					yield* writeTx(db, (tx) => {
						for (const path of files)
							tx.run("INSERT OR IGNORE INTO memory_mirror_config VALUES(?,?)", scope, path);
					});
					yield* activateMemoryMirrors(db, scope, yield* Clock.currentTimeMillis).pipe(
						Effect.mapError(unavailable),
					);
				}),
			),
	};
}
