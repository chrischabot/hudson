import { encodeUlidAt } from "@hudson/channels/profiles";
import {
	activateFrontstageHire,
	applyFrontstageCommand,
	FRONTSTAGE_REFUSALS,
	frontstageCommands,
	withExecutiveToolReceipt,
} from "@hudson/project/frontstage-commands";
import type { ProjectGrantClaims } from "@hudson/project/home";
import { recordObservations } from "@hudson/project/mission-observations";
import { RefusalSignal } from "@hudson/project/refusals";
import {
	CaptureFact,
	captureFact,
	EditorialGate,
	FilterFact,
	filterFact,
	readCandidates,
} from "@hudson/project/strategic-candidates";
import { runnerEvidenceAssignment } from "@hudson/project/work";
import { runnerReviewAssignment } from "@hudson/project/work-reviews";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { ConnectorRead } from "@hudson/protocol/executive-connectors";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { scopedSourceQuery } from "../executive-history.ts";
import { missionPhase } from "../mission-phase.ts";
import { recordHireNotice } from "../policy-host.ts";
import type { WorkAsks } from "./asks.ts";
import { MEMBER_JOIN_SQL } from "./constants.ts";
import type { MissionHomeContext } from "./context.ts";
import { forbidden, homeEpochOf, readTx, writeTx } from "./support.ts";
import type { MissionHomeApply } from "./types.ts";

export function makePrincipalTool(
	ctx: MissionHomeContext,
	apply: MissionHomeApply,
	asks: WorkAsks,
) {
	return (
		project: string,
		peer: string,
		thread: string,
		epoch: number,
		op: string,
		principalGeneration: number,
		instance: string,
		task: number,
		args: Record<string, unknown>,
		id: string,
	) =>
		ctx.useDb(project, (db) =>
			Effect.gen(function* () {
				const query = <A>(f: (tx: SqliteReadSyncTx) => A) => readTx(db, f, forbidden);
				const assigned = <A extends object>(
					tx: SqliteReadSyncTx,
					columns: string,
					roles: string,
					...domain: string[]
				) => {
					if (!ctx.boundHome(tx, project)) throw forbidden();
					const domainClause = domain.length
						? " AND EXISTS(SELECT 1 FROM json_each(bm.contract_json,'$.read_domains') WHERE value=?)"
						: "";
					const row = tx.get<A>(
						`SELECT ${columns} ${MEMBER_JOIN_SQL} AND m.generation=? AND json_extract(bm.contract_json,'$.role') IN (${roles})${domainClause}`,
						thread,
						peer,
						epoch,
						principalGeneration,
						...domain,
					);
					const homeEpoch = homeEpochOf(tx, project);
					return row && homeEpoch !== undefined ? { ...row, homeEpoch } : undefined;
				};
				const staffGrant = (
					homeEpoch: number,
					audience: readonly string[],
					allowed: string,
					seat?: {
						id: string;
						generation: number;
						workBinding: NonNullable<ProjectGrantClaims["workBinding"]>;
					},
				): ProjectGrantClaims => ({
					issuer: ctx.issuer,
					hostId: ctx.issuer,
					actorId: seat?.id ?? thread,
					seat: "staff",
					threadId: thread,
					projectId: project,
					homeEpoch,
					audience: [...audience],
					allowedOps: [allowed],
					...(seat
						? {
								seatId: seat.id,
								generation: seat.generation,
								actorPlacement: { hostId: peer, epoch },
								workBinding: seat.workBinding,
							}
						: {}),
				});
				if (op === "history_search" && args.threadId === thread) {
					const assignment = (tx: SqliteReadSyncTx) =>
						assigned<{ run: string }>(tx, "bm.child_run_id AS run", "'staff'");
					const member = yield* query(assignment);
					if (member)
						return {
							hits: yield* scopedSourceQuery(
								ctx.store,
								db,
								staffGrant(member.homeEpoch, ["staff", thread, member.run], op),
								op,
								args,
								ctx.transport.remote,
								(tx) => {
									if (!assignment(tx)) throw forbidden();
								},
							),
						};
				}
				if (op === "strategic_candidate") {
					const { source } = yield* Schema.decodeUnknownEffect(CaptureFact)(args, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(forbidden));
					if (source.sourceHome !== project || source.end - source.start > 512)
						return yield* forbidden();
					const assignment = (tx: SqliteReadSyncTx) => {
						const row = assigned<{
							audience: string;
							seat: string | null;
							mission: string;
							run: string;
						}>(
							tx,
							"bm.child_run_id AS run,m.id AS mission,m.audience,json_extract(bm.contract_json,'$.standingSeat.id') AS seat",
							"'staff'",
						);
						if (!row) throw forbidden();
						return row;
					};
					const active = yield* query(assignment);
					const grant = staffGrant(
						active.homeEpoch,
						["staff", thread, active.seat ?? thread, active.run],
						op,
					);
					const [hit] = yield* scopedSourceQuery(
						ctx.store,
						db,
						grant,
						op,
						source,
						ctx.transport.remote,
						assignment,
					);
					if (
						!hit ||
						canonicalJson(hit.span) !== canonicalJson(source) ||
						Buffer.byteLength(hit.snippet) !== source.end - source.start
					)
						return yield* forbidden();
					const now = yield* Clock.currentTimeMillis;
					return yield* writeTx(
						db,
						(tx) => {
							const author = assignment(tx);
							const mission = JSON.parse(author.audience) as string[];
							const fact = captureFact(
								tx,
								{
									scope: project,
									id: encodeUlidAt(now),
									span: source,
									quote: hit.snippet,
									audience: mission.includes("*")
										? hit.audience
										: hit.audience.includes("*")
											? mission
											: mission.filter((a) => hit.audience.includes(a)),
								},
								now,
							);
							tx.run(
								"INSERT OR IGNORE INTO mission_fact_candidates VALUES(?,?,?)",
								author.mission,
								principalGeneration,
								fact.candidate,
							);
							return fact;
						},
						forbidden,
					);
				}
				if (op === "connector_read") {
					const { validateOnly, ...readArgs } = args;
					const q = yield* Schema.decodeUnknownEffect(ConnectorRead)(readArgs, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(forbidden));
					const assignment = (tx: SqliteReadSyncTx) =>
						assigned<{ run: string; id: string; generation: number; audience: string }>(
							tx,
							"bm.child_run_id AS run,m.id,m.generation,m.audience",
							"'leaf','staff'",
							q.domain,
						);
					const starting = yield* query(assignment);
					if (starting) {
						const recipients = (raw: unknown) => {
							const upper = Schema.decodeUnknownSync(Schema.Array(Schema.String))(raw);
							const mission: string[] = JSON.parse(starting.audience);
							const shared = mission.includes("*")
								? upper
								: mission.filter((a) => upper.includes("*") || upper.includes(a));
							return [starting.run, ...shared.filter((a) => a !== "specialist")];
						};
						if (!ctx.connectors)
							return {
								state: "unavailable",
								reason: "Configure this Home's domain connector service.",
							};
						if (validateOnly === true) {
							const allowed = yield* ctx.connectors.checkAudience(project, q.domain, [
								"specialist",
							]);
							if (allowed.state !== "authorized") return { state: "unavailable" };
							return { state: "authorized", audience: recipients(allowed.audience) };
						}
						const result = yield* ctx.connectors.read(project, q, ["specialist"]);
						yield* writeTx(
							db,
							(tx) => {
								const member = assignment(tx);
								if (!member) throw forbidden();
								recordObservations(tx, member.id, member.generation, q.domain, result);
							},
							forbidden,
						);
						return result.state === "ready"
							? { ...result, audience: recipients(result.audience) }
							: result;
					}
				}
				const review =
					op === "review_artifact" || op === "work_review"
						? yield* query((tx) => {
								const row = runnerReviewAssignment(
									tx,
									String(args.assignmentId),
									thread,
									peer,
									epoch,
									principalGeneration,
								);
								const homeEpoch = homeEpochOf(tx, project);
								if (!row || homeEpoch === undefined) throw forbidden();
								return { ...row, homeEpoch };
							})
						: undefined;
				if (review && op === "review_artifact")
					return {
						digest: review.artifact_digest,
						locator: review.locator,
						...(review.bytes !== null
							? { artifactBytes: review.bytes }
							: {
									evidenceId: review.evidence_id,
									producer: {
										threadId: review.producer_thread_id,
										entryId: review.producer_entry_id,
									},
								}),
					};

				const author =
					op === "work_evidence"
						? yield* query((tx) => {
								const row = runnerEvidenceAssignment(
									tx,
									String(args.workItemId),
									thread,
									peer,
									epoch,
									principalGeneration,
								);
								if (!row) throw forbidden();
								return row;
							})
						: undefined;
				let grant: ProjectGrantClaims;
				if (review) {
					args = {
						...args,
						workItemId: review.work_item_id,
						workRevision: review.revision,
						evidenceId: review.evidence_id,
					};
					grant = staffGrant(review.homeEpoch, [review.reviewer_seat_id], "work_review", {
						id: review.reviewer_seat_id,
						generation: review.reviewer_generation,
						workBinding: {
							itemId: review.work_item_id,
							revision: review.revision,
							runId: review.run_id,
							reviewAssignment: review.id,
							reviewerMissionGeneration: principalGeneration,
						},
					});
				} else if (author)
					grant = staffGrant(author.homeEpoch, [author.seat], op, {
						id: author.seat,
						generation: author.generation,
						workBinding: {
							itemId: String(args.workItemId),
							revision: author.revision,
							runId: author.run,
							authorMissionGeneration: principalGeneration,
						},
					});
				else
					grant = yield* query((tx) => {
						const row = tx.get<{
							seat_id: string;
							role: ProjectGrantClaims["seat"];
							workspace: string;
							generation: number;
							audience: string;
							token: string | null;
							pass: string | null;
							cursor: number | null;
						}>(
							"SELECT s.*,d.token,a.pass,a.cursor FROM executive_principals s JOIN mission_placements p USING(thread_id) LEFT JOIN dream_contexts d ON s.role='dream' AND d.scope=s.scope AND d.thread=s.thread_id AND d.generation=s.generation AND d.instance=? AND d.task=? AND d.ready=1 LEFT JOIN investigator_context_assignments a ON a.scope=d.scope AND a.token=d.token WHERE s.scope=? AND s.thread_id=? AND s.active=1 AND p.host_id=? AND p.epoch=?",
							instance,
							task,
							project,
							thread,
							peer,
							epoch,
						);
						const homeEpoch = homeEpochOf(tx, project);
						if (!row || row.generation !== principalGeneration || homeEpoch === undefined)
							throw forbidden();
						if (row.role === "dream" && !row.token) throw forbidden();
						return {
							...(row.token ? { dreamContext: row.token } : {}),
							...(row.pass !== null && row.cursor !== null
								? { investigation: { pass: row.pass, cursor: row.cursor } }
								: {}),
							issuer: ctx.issuer,
							hostId: ctx.issuer,
							projectId: project,
							homeEpoch,
							seat: row.role,
							seatId: row.seat_id,
							workspace: row.workspace,
							generation: row.generation,
							threadId: thread,
							actorId: thread,
							audience: JSON.parse(row.audience) as string[],
							allowedOps: [op],
							actorPlacement: { hostId: peer, epoch },
						};
					});
				if (asks.ops.has(op)) return { ...(yield* asks.tool(db, grant, op, args, id)) };
				if (frontstageCommands.has(op)) {
					const now = yield* Clock.currentTimeMillis;
					const result = yield* ctx.homeWrite(db, grant, op, (tx) => {
						try {
							return applyFrontstageCommand(tx, grant, op, args, id, now);
						} catch (cause) {
							if (!(cause instanceof RefusalSignal) || !FRONTSTAGE_REFUSALS.has(cause.receipt.code))
								throw cause;
							const { code, detail, remedy, current } = cause.receipt;
							throw new HostCallError({
								code: "invalid",
								message: `${op} refused (${code}): ${detail} ${remedy}${current ? ` Current: ${JSON.stringify(current)}` : ""}`,
							});
						}
					});
					if (op !== "staff_hire" || ("state" in result && result.state === "active"))
						return result;
					const seat = String(args.seatId);
					const threadId = `thr_${encodeUlidAt(
						0,
						Buffer.from(sha256Hex(canonicalJson(["staff", project, seat])), "hex").subarray(0, 16),
					)}`;
					yield* ctx.transport.provisionStaff(project, seat, threadId);
					const hired = yield* ctx.homeWrite(db, grant, op, (tx) =>
						activateFrontstageHire(tx, grant, id, seat, threadId, now),
					);
					yield* recordHireNotice(ctx.store, {
						projectId: project,
						staffId: seat,
						roleId: String(args.roleId),
						noticeId: id,
					});
					return hired;
				}
				if (["candidate_inbox", "candidate_promote", "candidate_filter"].includes(op)) {
					const now = yield* Clock.currentTimeMillis;
					if (op === "candidate_filter") {
						const recovery = Object.hasOwn(args, "recoverFilter");
						const command = yield* Schema.decodeUnknownEffect(FilterFact)(
							recovery ? args.recoverFilter : args,
							{
								onExcessProperty: "error",
							},
						).pipe(Effect.mapError(forbidden));
						yield* missionPhase("before:candidate_filter", id);
						const result = yield* ctx.homeWrite(db, grant, op, (tx) =>
							withExecutiveToolReceipt(tx, grant, op, command, id, () => {
								if (recovery) throw forbidden();
								return filterFact(tx, grant, command, now);
							}),
						);
						yield* missionPhase("after:candidate_filter", id);
						return result;
					}
					if (op === "candidate_inbox") {
						yield* missionPhase("before:candidate_inbox", id);
						return yield* ctx.homeRead(db, grant, op, (tx) => ({
							candidates: readCandidates(tx, grant),
						}));
					}
					const gate = yield* Schema.decodeUnknownEffect(EditorialGate)(args, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(forbidden));
					const [candidate] = yield* ctx.homeRead(db, grant, op, (tx) =>
						readCandidates(tx, grant, gate.candidate),
					);
					if (!candidate || candidate.revision !== gate.expectedRevision) return yield* forbidden();
					if (!(gate.projectImpact && gate.externalFact && gate.novel))
						return yield* ctx.homeWrite(db, grant, op, (tx) =>
							filterFact(
								tx,
								grant,
								{
									candidate: gate.candidate,
									expectedRevision: gate.expectedRevision,
									forward: false,
								},
								now,
							),
						);
					op = "memory_write";
					grant = { ...grant, allowedOps: [op] };
					args = {
						action: "save",
						expectedRevision: 0,
						entryId: `fact-${gate.candidate}`,
						category: "knowledge",
						subject: gate.subject,
						text: candidate.quote,
						source_spans: [candidate.source],
						editorial: gate,
					};
				}
				const outcome = yield* apply({
					projectId: project,
					owner: false,
					op,
					args,
					requestId: id,
					token: yield* ctx.signGrant(grant),
				});
				if (
					op === "decision_propose" &&
					outcome.status === "needs_owner" &&
					"decisionId" in outcome
				)
					return { decisionId: outcome.decisionId, disposition: "needs_owner" };
				if (op === "decision_propose" && outcome.status === "refused" && "detail" in outcome)
					return yield* new HostCallError({ code: "invalid", message: String(outcome.detail) });
				if (op === "memory_write" && outcome.status === "refused")
					return {
						disposition: "refused",
						reason: "code" in outcome ? outcome.code : "invalid_memory",
					};
				if (outcome.status !== "applied") return yield* forbidden();
				return { ...outcome.result };
			}),
		);
}
