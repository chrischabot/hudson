import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type DirectoryUpdate,
	drainRegistryUpdates,
	drainWorkAssignments,
	type WorkDelivery,
} from "@hudson/project/bus";
import { mirrorProjectDirectorySync } from "@hudson/project/directory-mirror";
import { verifyProjectGrantToken } from "@hudson/project/home";
import type { HomeReadView } from "@hudson/project/home-views";
import { teamReturns } from "@hudson/project/mission-reviews";
import {
	advanceMissionPlacement,
	drainMissionOutbox,
	type MissionDelivery,
} from "@hudson/project/mission-routing";
import {
	activeElapsed,
	beginMissionSweep,
	escalateMission,
	sweepActive,
} from "@hudson/project/mission-sweeps";
import { type ObservedWorker, runCoordinatorSweep } from "@hudson/project/plans";
import { recordRunObservedSync } from "@hudson/project/work";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { MissionCommand } from "@hudson/protocol/executive";
import { AccountId, ProjectId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { missionPhase } from "../mission-phase.ts";
import type { MissionHomeContext } from "./context.ts";
import {
	eventRefusal,
	forbidden,
	homeMeta,
	readTx,
	scopeAudience,
	unavailable,
	wireOutcome,
	writeTx,
} from "./support.ts";
import type { InspectWorkInput, ObserveRunInput } from "./types.ts";

function runSafeGit(dir: string, args: readonly string[]): string | null {
	const res = spawnSync(
		"git",
		[
			"-C",
			dir,
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"diff.external=false",
			...args,
		],
		{
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
				LC_ALL: "C",
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		},
	);
	return res.status === 0 ? res.stdout : null;
}

function probeWorkspaceGitSync(
	candidates: readonly { readonly dir: string; readonly forceIndependent: boolean }[],
): {
	readonly repoId?: string;
	readonly workspaceMode?: "independent" | "shared";
	readonly changedPaths?: readonly string[];
	readonly renamedPaths?: readonly { readonly from: string; readonly to: string }[];
} {
	for (const candidate of candidates) {
		const st = lstatSync(candidate.dir, { throwIfNoEntry: false });
		if (!st?.isDirectory()) continue;
		const dir = realpathSync(candidate.dir);
		const commonOut = runSafeGit(dir, ["rev-parse", "--git-common-dir"]);
		const gitDirOut = runSafeGit(dir, ["rev-parse", "--git-dir"]);
		if (commonOut === null || gitDirOut === null) continue;
		const commonDir = realpathSync(resolve(dir, commonOut.trim()));
		const gitDir = realpathSync(resolve(dir, gitDirOut.trim()));
		const remoteUrl = runSafeGit(dir, ["config", "--get", "remote.origin.url"])?.trim();
		const repoId = remoteUrl && remoteUrl.length > 0 ? remoteUrl : commonDir;
		const workspaceMode: "independent" | "shared" =
			candidate.forceIndependent || gitDir !== commonDir ? "independent" : "shared";
		const statusOut = runSafeGit(dir, ["status", "--porcelain=v1", "-z", "-uall"]);
		const changedPaths: string[] = [];
		const renamedPaths: { readonly from: string; readonly to: string }[] = [];
		if (statusOut !== null && statusOut.length > 0) {
			const parts = statusOut.split("\0");
			for (let i = 0; i < parts.length; i += 1) {
				const token = parts[i];
				if (!token || token.length < 4) continue;
				const xy = token.slice(0, 2);
				const filePath = token.slice(3);
				if (xy[0] === "R" || xy[1] === "R" || xy[0] === "C" || xy[1] === "C") {
					const origPath = parts[i + 1];
					i += 1;
					changedPaths.push(filePath);
					if (origPath) {
						changedPaths.push(origPath);
						renamedPaths.push({ from: origPath, to: filePath });
					}
				} else {
					changedPaths.push(filePath);
				}
			}
		}
		return { repoId, workspaceMode, changedPaths, renamedPaths };
	}
	return {};
}

export function makeMissionHomeOps(ctx: MissionHomeContext) {
	const resumedOutboxes = new Set<string>();
	const mirrorToAccount = (update: DirectoryUpdate) =>
		Clock.currentTimeMillis.pipe(
			Effect.flatMap((now) =>
				ctx.withDb(update.accountId, (db) =>
					writeTx(db, (tx) => mirrorProjectDirectorySync(tx, update, now)),
				),
			),
			Effect.as(true),
		);
	return {
		read: (
			projectId: string,
			owner: boolean,
			view: HomeReadView = "events",
			page: { limit?: number; cursor?: string; id?: string; query?: string } = {},
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					if (!owner) return yield* forbidden();
					const service = yield* RcMap.get(ctx.registry, projectId);
					const rawCursor = page.cursor;
					const cursor = rawCursor
						? yield* Effect.try({
								try: () =>
									Schema.decodeUnknownSync(
										Schema.Struct({
											projectId: Schema.String,
											view: Schema.String,
											asOfSeq: Schema.Int,
											offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
											fragment: Schema.optionalKey(
												Schema.Struct({
													recordId: Schema.String,
													fragmentIndex: Schema.Int,
													totalFragments: Schema.Int,
													fragmentDigest: Schema.String,
												}),
											),
										}),
									)(JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"))),
								catch: forbidden,
							})
						: undefined;
					return yield* service
						.read({
							view,
							...(cursor ? { cursor } : {}),
							...(page.limit ? { limit: page.limit } : {}),
							...(page.id !== undefined ? { id: page.id } : {}),
							...(page.query !== undefined ? { query: page.query } : {}),
							callerAudience: ["owner", ctx.identity.principalId],
						})
						.pipe(Effect.mapError(unavailable));
				}),
			),
		homeRoute: (project: string) =>
			Effect.gen(function* () {
				const account = Schema.is(AccountId)(project);
				if (
					(!Schema.is(ProjectId)(project) && !account) ||
					!existsSync(join(ctx.home, "projects", `${account ? "account" : project}.sqlite`))
				)
					return null;
				const meta = yield* ctx.useDb(project, (db) => readTx(db, (tx) => homeMeta(tx, project)));
				return meta && (account || meta.status !== "deleted")
					? { homeHostId: meta.homeHostId, homeEpoch: meta.homeEpoch }
					: null;
			}),
		actor: (
			project: string,
			peer: string,
			thread: string,
			epoch: number,
			id: string,
			command: MissionCommand,
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					const service = yield* RcMap.get(ctx.registry, project);
					const grant = yield* readTx(service.connection, (tx) => {
						const m = tx.get<{ seat: "mission" | "ops" | "staff"; audience: string }>(
							"SELECT CASE ? WHEN mission_thread_id THEN 'mission' WHEN ops_thread_id THEN 'ops' ELSE 'staff' END AS seat,audience FROM missions WHERE id=? AND generation=? AND EXISTS(SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?)",
							thread,
							command.missionId,
							command.op === "mission_dispatch" ? 1 : command.generation,
							thread,
							peer,
							epoch,
						);
						if (!m) throw forbidden();
						return {
							...ctx.actorClaims(tx, project, thread, m.seat, command.op, { hostId: peer, epoch }),
							audience: Schema.decodeUnknownSync(Schema.Array(Schema.String))(
								JSON.parse(m.audience),
							),
						};
					});
					const token = yield* ctx.signGrant(grant);
					const { op, ...args } = command;
					yield* missionPhase(`before:${op}`, id);
					const result = yield* service
						.apply({ requestId: id, op, args, grant, grantToken: token })
						.pipe(Effect.mapError(unavailable));
					yield* missionPhase(`after:${op}`, id);
					return wireOutcome(result);
				}),
			),
		inspect: (
			project: string,
			peer: string,
			thread: string,
			epoch: number,
			mission: string,
			generation: number,
			work?: InspectWorkInput,
		) =>
			ctx.boundWrite(project, (tx) => {
				const row = tx.get<{
					revision: number;
					state: string;
					current: number;
					mission_thread_id: string;
					audience: string;
					settlement_draft: string | null;
				}>(
					`SELECT m.* FROM missions m JOIN mission_placements p ON p.thread_id=? AND p.host_id=? AND p.epoch=? WHERE m.id=? AND m.generation=? AND (m.mission_thread_id=? OR EXISTS(SELECT 1 FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id WHERE bm.child_thread_id=p.thread_id AND b.mission_id=m.id AND b.generation=m.generation))`,
					thread,
					peer,
					epoch,
					mission,
					generation,
					thread,
				);
				if (!row) return { current: false } as const;
				const member = tx.get<{
					barrier_id: string;
					child_run_id: string;
					terminal_state: string | null;
					contract_json: string;
				}>(
					"SELECT m.* FROM barrier_members m JOIN barriers b ON b.id=m.barrier_id WHERE b.mission_id=? AND b.generation=? AND m.child_thread_id=? ORDER BY (m.terminal_state IS NULL) DESC,m.rowid DESC LIMIT 1",
					mission,
					generation,
					thread,
				);
				const seat = member ? JSON.parse(member.contract_json).standingSeat : undefined;
				const seatCurrent =
					!seat ||
					!!tx.get(
						"SELECT 1 FROM staff_seats WHERE id=? AND thread_id=? AND host_id=? AND generation=? AND state='active'",
						seat.id,
						thread,
						peer,
						seat.generation,
					);
				const current =
					row.current === 1 && !["cancelled", "settled", "superseded"].includes(row.state);
				const coordinator = thread === row.mission_thread_id;
				const canWrite = seatCurrent && (!member || member.terminal_state === null);
				if (
					work &&
					current &&
					canWrite &&
					(!member ? !work.run : work.run === member.child_run_id)
				) {
					tx.run(
						"INSERT INTO mission_worker_progress VALUES(?,?,?,?,?) ON CONFLICT(mission_id,generation,thread_id,run_id) DO UPDATE SET completed_ms=max(completed_ms,excluded.completed_ms)",
						mission,
						generation,
						thread,
						member?.child_run_id ?? mission,
						work.at,
					);
					tx.run(
						"UPDATE missions SET updated_ms=max(updated_ms,?) WHERE id=? AND generation=?",
						work.at,
						mission,
						generation,
					);
				}
				return {
					current,
					state: row.state,
					canWrite,
					delegatedPaths: member
						? tx
								.all<{ path: string }>(
									"SELECT j.value AS path FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id,json_each(bm.contract_json,'$.write_paths') j WHERE b.mission_id=? AND b.generation=? AND bm.parent_thread_id=? AND bm.target_host_id=? AND bm.terminal_state IS NULL",
									mission,
									generation,
									thread,
									peer,
								)
								.map((r) => r.path)
						: [],
					...(coordinator
						? {
								decisionsNeeded: tx
									.all<{ id: string }>(
										"SELECT d.id FROM decisions d WHERE d.state='open' AND (d.asker_id=? OR EXISTS(SELECT 1 FROM decision_waiters w WHERE w.decision_id=d.id AND w.waiter_id=?)) ORDER BY d.created_at,d.id LIMIT 8",
										thread,
										thread,
									)
									.map((d) => d.id),
								strategicFacts: tx
									.all<{ id: string; source_spans: string }>(
										"SELECT c.id,c.source_spans FROM mission_fact_candidates f JOIN strategic_fact_candidates c ON f.candidate=c.id WHERE f.mission=? AND f.generation=? AND c.disposition IN ('pending','forwarded','saved') AND NOT EXISTS(SELECT 1 FROM json_each(?) a WHERE NOT EXISTS(SELECT 1 FROM json_each(c.audience) ca WHERE ca.value IN ('*',a.value))) ORDER BY c.created_ms,c.id LIMIT 12",
										mission,
										generation,
										row.audience,
									)
									.map((c) => ({
										candidateId: c.id,
										source_spans: JSON.parse(c.source_spans),
										audience: JSON.parse(row.audience),
									})),
								returns: teamReturns(tx, mission, generation),
								settlementEvidence: tx.all<{ outcome: string; n: number }>(
									"SELECT m.terminal_state AS outcome,count(*) AS n FROM barrier_members m JOIN barriers b ON m.barrier_id=b.id WHERE b.mission_id=? AND b.generation=? AND m.terminal_state IS NOT NULL GROUP BY m.terminal_state ORDER BY m.terminal_state",
									mission,
									generation,
								),
								artifactRefs: tx
									.all<{ digest: string }>(
										"SELECT DISTINCT a.digest FROM mission_artifacts a JOIN barrier_members bm ON bm.child_run_id=a.run JOIN barriers b ON b.id=bm.barrier_id AND b.mission_id=a.mission AND b.generation=a.generation WHERE a.mission=? AND a.generation=? AND bm.result_json IS NOT NULL ORDER BY a.digest LIMIT 16",
										mission,
										generation,
									)
									.map((a) => a.digest),
							}
						: {}),
					...(coordinator && row.settlement_draft
						? { settlementDraft: JSON.parse(row.settlement_draft) }
						: {}),
					openAssignments: !!tx.get(
						"SELECT 1 FROM barriers b WHERE b.mission_id=? AND b.generation=? AND ((b.mode='sleep' AND b.state='waiting') OR EXISTS(SELECT 1 FROM barrier_members bm WHERE bm.barrier_id=b.id AND bm.terminal_state IS NULL))",
						mission,
						generation,
					),
					revision: row.revision,
					audience: JSON.parse(row.audience),
					...(member ? { barrierId: member.barrier_id, childRunId: member.child_run_id } : {}),
				};
			}),
		confirmedSetups: (project: string) =>
			ctx.boundRead(project, (tx) => {
				const seat = tx.get<{
					thread: string;
					host: string;
					epoch: number;
					generation: number;
				}>(
					"SELECT s.thread_id AS thread,p.host_id AS host,p.epoch,s.generation FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.role=? AND s.active=1 AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=s.scope AND c.seat=s.seat_id) LIMIT 1",
					project,
					Schema.is(AccountId)(project) ? "chief" : "manager",
				);
				return seat
					? tx
							.all<{ id: string; card: string }>(
								"SELECT id,card FROM executive_setups WHERE state='confirmed' ORDER BY created_ms,id",
							)
							.map((r) => ({ roomSeat: seat, id: r.id, digest: sha256Hex(r.card) }))
					: [];
			}),
		resumeOutbox: (project: string) =>
			Effect.gen(function* () {
				if (resumedOutboxes.has(project)) return;
				yield* ctx.boundWrite(project, (tx) => {
					tx.run(
						"UPDATE mission_outbox SET state='ready',lease_id=NULL,lease_until_ms=0,due_ms=0 WHERE state='leased'",
					);
				});
				resumedOutboxes.add(project);
			}),
		drain: (
			project: string,
			send: (d: MissionDelivery) => Effect.Effect<boolean, HostCallError>,
			destination: string,
			sendWork: (d: WorkDelivery) => Effect.Effect<boolean, HostCallError>,
		) =>
			ctx.withDb(project, (db) =>
				drainMissionOutbox(
					db,
					(delivery) =>
						delivery.kind === "settlement"
							? missionPhase("before:settlement-delivery", delivery.key).pipe(
									Effect.andThen(() => send(delivery)),
									Effect.tap((accepted) =>
										accepted
											? missionPhase("after:settlement-delivery", delivery.key)
											: Effect.void,
									),
								)
							: send(delivery),
					destination,
				).pipe(
					Effect.andThen(drainWorkAssignments(db, sendWork, destination)),
					Effect.andThen(
						destination === ctx.identity.hostId &&
							existsSync(join(ctx.home, "projects", "account.sqlite"))
							? drainRegistryUpdates(db, mirrorToAccount)
							: Effect.void,
					),
					Effect.mapError(unavailable),
				),
			),
		move: (project: string, thread: string, peer: string, epoch: number, to: string) =>
			ctx.withDb(project, (db) =>
				advanceMissionPlacement(db, thread, peer, epoch, to, ctx.identity.hostId).pipe(
					Effect.mapError(unavailable),
				),
			),
		sweep: (
			project: string,
			now: number,
			observe: (
				host: string,
				thread: string,
				epoch: number,
				run: string,
			) => Effect.Effect<
				{
					readonly running: boolean;
					readonly lastProgress: number;
					readonly repoId?: string;
					readonly workspaceMode?: "independent" | "shared";
					readonly changedPaths?: readonly string[];
					readonly renamedPaths?: readonly { readonly from: string; readonly to: string }[];
				} | null,
				HostCallError
			>,
		) =>
			ctx.withDb(project, (db) =>
				Effect.gen(function* () {
					const members = yield* writeTx(db, (tx) =>
						ctx.boundHome(tx, project) ? beginMissionSweep(tx, now) : [],
					);
					const observed = yield* Effect.forEach(
						members,
						(m) =>
							Effect.gen(function* () {
								const probe =
									m.terminal || m.question
										? null
										: yield* observe(m.host, m.thread, m.epoch, m.run).pipe(
												Effect.orElseSucceed(() => null),
											);
								const progress = Math.max(probe?.lastProgress ?? 0, m.lastProgress);
								const localGit =
									m.host === ctx.identity.hostId && probe?.repoId === undefined
										? yield* ctx.store
												.read((tx) => {
													const row = tx.get<{ readonly directory_path: string }>(
														"SELECT directory_path FROM threads WHERE thread_id = ?",
														m.thread,
													);
													if (!row)
														return [] as {
															readonly dir: string;
															readonly forceIndependent: boolean;
														}[];
													const bindings = tx.all<{ readonly value_json: string }>(
														"SELECT value_json FROM kv WHERE key LIKE ?",
														`workspace_binding:${m.thread}:%`,
													);
													const candidates: {
														readonly dir: string;
														readonly forceIndependent: boolean;
													}[] = [];
													for (const b of bindings) {
														try {
															const parsed = JSON.parse(b.value_json) as {
																readonly checkout?: unknown;
																readonly isolation?: unknown;
															};
															if (typeof parsed.checkout === "string") {
																candidates.push({
																	dir: parsed.checkout,
																	forceIndependent: parsed.isolation === "worktree",
																});
															}
														} catch {}
													}
													const launchRow = tx.get<{ readonly value_json: string }>(
														"SELECT value_json FROM kv WHERE key = ?",
														`runner_launch:${m.thread}`,
													);
													if (launchRow) {
														try {
															const parsed = JSON.parse(launchRow.value_json) as {
																readonly workspaceRoot?: unknown;
																readonly cwd?: unknown;
															};
															if (typeof parsed.workspaceRoot === "string") {
																candidates.push({
																	dir: parsed.workspaceRoot,
																	forceIndependent: false,
																});
															}
															if (typeof parsed.cwd === "string") {
																candidates.push({ dir: parsed.cwd, forceIndependent: false });
															}
														} catch {}
													}
													candidates.push({
														dir: join(row.directory_path, "workspace"),
														forceIndependent: true,
													});
													candidates.push({ dir: row.directory_path, forceIndependent: false });
													return candidates;
												})
												.pipe(
													Effect.map((candidates) => probeWorkspaceGitSync(candidates)),
													Effect.orElseSucceed(
														() => ({}) as ReturnType<typeof probeWorkspaceGitSync>,
													),
												)
										: ({} as ReturnType<typeof probeWorkspaceGitSync>);
								const repoId = probe?.repoId ?? localGit.repoId;
								const workspaceMode = probe?.workspaceMode ?? localGit.workspaceMode;
								const changedPaths = probe?.changedPaths ?? localGit.changedPaths;
								const renamedPaths = probe?.renamedPaths ?? localGit.renamedPaths;
								const worker: ObservedWorker = {
									threadId: m.thread,
									bindingId: m.thread,
									hostId: m.host,
									missionId: m.mission,
									generation: m.generation,
									workItemOpen: !!m.workOpen,
									hasProof: !!m.hasProof,
									settledForMs: Math.max(0, now - m.settled),
									epoch: m.epoch,
									runId: m.run,
									kind: "spawned",
									state:
										m.terminal === "failed"
											? "failed"
											: m.terminal
												? "settled"
												: m.question
													? "waiting_owner"
													: probe?.running
														? "running"
														: "idle",
									sourceRevision: progress,
									hostReachable: probe !== null,
									silentForMs: progress > 0 ? Math.max(0, now - progress) : 0,
									...(repoId !== undefined ? { repoId } : {}),
									...(workspaceMode !== undefined ? { workspaceMode } : {}),
									...(changedPaths !== undefined ? { changedPaths } : {}),
									...(renamedPaths !== undefined ? { renamedPaths } : {}),
								};
								return worker;
							}),
						{ concurrency: 4 },
					);
					if (observed.length)
						yield* writeTx(db, (tx) => {
							if (!ctx.boundHome(tx, project) || !sweepActive(tx)) return;
							const stalled = 12 * 3600000;
							for (const parent of members.filter(
								(m) => m.run === m.mission && activeElapsed(tx, m.updated, now) >= stalled,
							)) {
								const expected = members.filter(
									(m) =>
										m.mission === parent.mission &&
										m.generation === parent.generation &&
										!m.terminal,
								);
								const silent = expected.every(
									(m) =>
										observed.some(
											(o) =>
												o.threadId === m.thread &&
												o.runId === m.run &&
												o.hostReachable &&
												activeElapsed(tx, now - o.silentForMs, now) >= stalled,
										) &&
										!!tx.get(
											"SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?",
											m.thread,
											m.host,
											m.epoch,
										),
								);
								if (
									!silent ||
									!tx.get(
										"SELECT 1 FROM missions WHERE current=1 AND id=? AND generation=? AND revision=? AND updated_ms=? AND state IN ('reserved','running','waiting') AND NOT EXISTS(SELECT 1 FROM executive_mission_holds WHERE mission_id=? AND generation=? AND cause='stalled')",
										parent.mission,
										parent.generation,
										parent.revision,
										parent.updated,
										parent.mission,
										parent.generation,
									)
								)
									continue;
								escalateMission(
									tx,
									parent.mission,
									parent.generation,
									"stalled",
									sha256Hex(
										canonicalJson([
											parent.mission,
											parent.generation,
											parent.revision,
											expected.map((m) => [m.thread, m.run, m.epoch]),
										]),
									),
									now,
									{
										at: now,
										activeSilenceMs: activeElapsed(tx, parent.updated, now),
										assignments: expected.length - 1,
									},
								);
							}
						});
					if (members.length)
						yield* missionPhase(
							observed.some((o) => !o.hostReachable)
								? "after:sweep-unreachable"
								: "after:sweep-observed",
							project,
						);
					if (observed.length)
						yield* runCoordinatorSweep(
							db,
							observed.filter((o) => o.runId !== o.missionId),
							now,
						).pipe(Effect.mapError(unavailable));
				}),
			),
		observeRun: (input: ObserveRunInput) =>
			Effect.gen(function* () {
				if (!Schema.is(ProjectId)(input.projectId))
					return yield* new HostCallError({ code: "invalid", message: "Invalid project ID" });
				let actorId: string | undefined;
				let hostId = input.hostId;
				const presentedToken = input.grantToken;
				if (presentedToken !== undefined) {
					const verified = yield* Effect.tryPromise({
						try: () =>
							verifyProjectGrantToken(presentedToken, ctx.verify, {
								algorithms: ["ES256"],
								expectedIssuer: ctx.issuer,
								expectedAudience: scopeAudience(input.projectId),
							}),
						catch: forbidden,
					});
					if (
						verified.projectId !== input.projectId ||
						(verified.seat !== "owner" &&
							verified.seat !== "system" &&
							verified.threadId !== input.threadId)
					)
						return yield* forbidden();
					if (verified.seat === "staff") actorId = verified.seatId ?? verified.actorId;
					hostId = verified.hostId;
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const projectTotals = yield* ctx.boundWrite(
					input.projectId,
					(tx) =>
						recordRunObservedSync(tx, {
							projectId: input.projectId,
							hostId,
							threadId: input.threadId,
							...(actorId !== undefined ? { actorId } : {}),
							runId: input.runId,
							...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
							phase: input.phase,
							usedByTriggerAndModel: input.usedByTriggerAndModel,
							...(input.committedSpend !== undefined
								? { committedSpend: input.committedSpend }
								: {}),
							nowMs,
						}),
					eventRefusal,
				);
				return { projectTotals };
			}),
	};
}
