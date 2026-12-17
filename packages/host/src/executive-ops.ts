import { channel } from "node:diagnostics_channel";
import { join } from "node:path";
import { encodeUlidAt } from "@hudson/channels/profiles";
import {
	ExecutiveAction,
	executiveEffectDigest,
	executiveFloor,
} from "@hudson/policy/executive-floors";
import type { PolicyServiceApi } from "@hudson/policy/service";
import {
	authorizeEffectCapability,
	openHeldConnectorDecision,
	termsDigest,
	transferHeldConnectorDecisions,
	unsupportedEffect,
} from "@hudson/project/decisions";
import type { ProjectGrantClaims } from "@hudson/project/home";
import { lecturePermitted } from "@hudson/project/lecture-reservations";
import { applyMissionCommand } from "@hudson/project/missions";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { requestsAllChangesCommit } from "@hudson/protocol/decisions-executive";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import type { Domain, ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import { EffectApproval as Approval, connectorAction } from "@hudson/protocol/executive-effects";
import { PositiveInt, ThreadId } from "@hudson/protocol/ids";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import { deliverExecutiveEffect } from "./executive-delivery.ts";
import { executeWorkspaceGit, prepareWorkspaceCommit, scanCommitTree } from "./executive-git.ts";
import { type SourceTransport, scopedSourceQuery, verifyHome } from "./executive-history.ts";
import { missionPhase } from "./mission-phase.ts";
import type { HostStoreWorkerService } from "./store.ts";

const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Run = Schema.Struct({
	thread: Schema.optionalKey(ThreadId),
	brief: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
	durationMs: PositiveInt.check(Schema.isLessThanOrEqualTo(120000)),
});
const Call = Schema.Struct({
	run: Key,
	effectKey: Key,
	action: ExecutiveAction,
	requestApproval: Schema.optionalKey(Schema.Boolean),
});
const MAX_CALLS = 8;
const MAX_BYTES = 8192;
const fail = () =>
	new HostCallError({
		code: "forbidden",
		message: "Direct execution requires current scoped authority.",
	});
const decode = <S extends Schema.Top>(schema: S, value: unknown) =>
	Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
		Effect.mapError(fail),
	) as Effect.Effect<S["Type"], HostCallError, S["DecodingServices"]>;
const denied = (reason: string) => ({ state: "denied", result: { reason } });
const size = (value: unknown) => Buffer.byteLength(canonicalJson(value));
const summarize = (json: string, max: number) =>
	Buffer.byteLength(json) <= max
		? JSON.parse(json)
		: { resultDigest: sha256Hex(json), bytes: Buffer.byteLength(json) };
interface DirectRun {
	id: string;
	scope: string;
	thread: string;
	seat_id: string;
	generation: number;
	cause: string;
	deadline_ms: number;
	brief: string;
	host: string;
	epoch: number;
	mission: string;
	mission_thread: string;
	calls: number;
	returned_bytes: number;
	state: string;
	reason: string | null;
}
function capability(tx: SqliteReadSyncTx, scope: string, key: string) {
	const cap = tx.get<{ digest: string; expires_ms: number; revoked: number }>(
		"SELECT digest,expires_ms,revoked FROM executive_capabilities WHERE scope=? AND effect_key=?",
		scope,
		key,
	);
	return cap
		? { bindingDigest: cap.digest, expiresMs: cap.expires_ms, revoked: !!cap.revoked }
		: undefined;
}
function workspace(store: HostStoreWorkerService, grant: ProjectGrantClaims) {
	return store
		.read(
			(tx) =>
				tx.get<{ directory_path: string }>(
					"SELECT directory_path FROM threads WHERE thread_id=? AND placement_state='here' AND host_id=?",
					grant.threadId,
					grant.hostId,
				)?.directory_path,
		)
		.pipe(Effect.mapError(fail));
}
function handoff(tx: SqliteSyncTx, row: DirectRun, now: number, reason: string) {
	if (row.state === "complete") return { disposition: "complete", run: row.id };
	if (row.state === "direct") {
		const authority = tx.get<{ host_id: string }>(
			"SELECT p.host_id FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.seat_id=? AND s.role='ops' AND s.active=1 AND s.thread_id=? AND s.generation=?",
			row.scope,
			row.seat_id,
			row.thread,
			row.generation,
		);
		if (!authority) {
			tx.run(
				"UPDATE executive_direct_runs SET state='complete',reason='revoked' WHERE id=?",
				row.id,
			);
			return { disposition: "revoked", run: row.id };
		}
		const seatRole = row.scope.startsWith("acct_") ? "chief" : "manager";
		const front = tx.get<{ audience: string }>(
			"SELECT audience FROM executive_principals WHERE scope=? AND role=? AND active=1 LIMIT 1",
			row.scope,
			seatRole,
		);
		const frontAudience =
			front && (JSON.parse(front.audience) as readonly string[]).includes(seatRole)
				? (["owner", seatRole] as const)
				: (["owner"] as const);
		applyMissionCommand(
			tx,
			{
				grant: {
					issuer: row.host,
					hostId: row.host,
					homeEpoch: 1,
					projectId: row.scope,
					threadId: row.thread,
					actorId: row.thread,
					seat: "system",
					allowedOps: ["mission_dispatch"],
					audience: [...frontAudience],
				},
				op: "mission_dispatch",
				requestId: row.id,
				args: {
					missionId: row.mission,
					missionThreadId: row.mission_thread,
					opsThreadId: row.thread,
					causeKey: row.cause,
					brief:
						row.brief +
						"\nInspect effect receipts for direct run " +
						row.id +
						" before continuing.",
					targetHostId: authority.host_id,
					audience: [...frontAudience],
				},
			},
			now,
		);
		tx.run(
			"UPDATE executive_direct_runs SET state='mission',reason=? WHERE id=? AND state='direct'",
			reason,
			row.id,
		);
		transferHeldConnectorDecisions(tx, row.scope, now, row.id);
	}
	return {
		disposition: "handoff",
		missionId: row.mission,
		run: row.id,
		reason: row.reason ?? reason,
	};
}
function exhausted(row: DirectRun, now: number, calls = row.calls, bytes = row.returned_bytes) {
	if (row.state !== "direct" || now >= row.deadline_ms) return "deadline";
	if (calls >= MAX_CALLS) return "calls";
	return bytes >= MAX_BYTES ? "bytes" : undefined;
}
function charge<A>(tx: SqliteSyncTx, row: DirectRun, now: number, value: A, calls = row.calls) {
	const bytes = size(value);
	tx.run(
		"UPDATE executive_direct_runs SET returned_bytes=min(8192,returned_bytes+?) WHERE id=?",
		bytes,
		row.id,
	);
	const reason = exhausted(row, now, calls, row.returned_bytes + bytes);
	return reason ? handoff(tx, row, now, reason) : value;
}
function reconcileDirectRuns(tx: SqliteSyncTx, scope: string, now: number) {
	for (const row of tx.all<DirectRun>(
		"SELECT a.* FROM executive_direct_runs a WHERE a.scope=? AND a.state='direct' AND EXISTS(SELECT 1 FROM executive_direct_runs b WHERE b.scope=a.scope AND b.seat_id=a.seat_id AND b.generation=a.generation AND b.state='direct' AND (b.started_ms,b.id)<(a.started_ms,a.id)) ORDER BY a.started_ms,a.id",
		scope,
	))
		handoff(tx, row, now, "concurrent_run");
}
export function expireDirect(tx: SqliteSyncTx, scope: string, now: number) {
	transferHeldConnectorDecisions(tx, scope, now);
	reconcileDirectRuns(tx, scope, now);
	for (const row of tx.all<DirectRun>(
		"SELECT * FROM executive_direct_runs WHERE scope=? AND state='direct' AND deadline_ms<=? LIMIT 32",
		scope,
		now,
	))
		handoff(tx, row, now, "deadline");
}
function spendHeld(tx: SqliteReadSyncTx, thread: string, action: string) {
	return (
		action === "spend" &&
		!!tx.get(
			"SELECT 1 FROM executive_mission_holds h JOIN missions m ON m.id=h.mission_id AND m.generation=h.generation WHERE m.mission_thread_id=? AND m.current=1",
			thread,
		)
	);
}
function currentRun(tx: SqliteReadSyncTx, grant: ProjectGrantClaims, run: string, op: string) {
	verifyHome(tx, grant, op);
	const row = tx.get<DirectRun>(
		"SELECT * FROM executive_direct_runs WHERE id=? AND scope=?",
		run,
		grant.projectId,
	);
	const missionReader = grant.seat === "mission" && row?.mission_thread === grant.threadId;
	const permitted =
		op === "effect_receipts"
			? grant.seat === "owner" || missionReader
			: op === "mission_effect"
				? missionReader && row?.state === "mission"
				: grant.seat === "ops" &&
					grant.threadId === row?.thread &&
					grant.generation === row.generation;
	if (!row || !permitted) throw fail();
	return row;
}
export function recordConnectorHandoff(
	tx: SqliteSyncTx,
	scope: string,
	input: { domain: string; target: string },
	key: string,
	reason: string,
	at: number,
) {
	tx.run(
		"INSERT OR IGNORE INTO executive_room_notices VALUES(?,'pending_handoff',?,'[\"owner\"]',?)",
		sha256Hex(canonicalJson([scope, input.domain, input.target, key, "human_required"])),
		canonicalJson({
			summary: `${input.target} · ${reason}`,
			effectKey: key,
			target: input.target,
			source: input.domain,
		}),
		at,
	);
}

export function meteredConnector(
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	op: string,
	args: Record<string, unknown>,
	id: string,
	audienceCheck: Effect.Effect<Record<string, unknown>, HostCallError>,
	work: Effect.Effect<Record<string, unknown>, HostCallError>,
) {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const digest = sha256Hex(canonicalJson([op, args]));
		const reservation = yield* db
			.writeImmediate(
				(tx): { run?: string; cached?: boolean; receipt?: Record<string, unknown> } => {
					verifyHome(tx, grant, op);
					if (grant.seat !== "ops") return {};
					const prior = tx.get<{ digest: string; result: string | null }>(
						"SELECT c.digest,c.result FROM connector_call_receipts c JOIN executive_direct_runs r ON r.id=c.run WHERE r.scope=? AND r.thread=? AND r.generation=? AND c.id=?",
						grant.projectId,
						grant.threadId,
						grant.generation ?? 0,
						id,
					);
					if (prior?.digest === digest)
						return {
							cached: true,
							receipt: prior.result
								? JSON.parse(prior.result)
								: {
										state: "unknown",
										reason: "An earlier connector call has no confirmed response.",
									},
						};
					const conflict = { state: "denied", reason: "idempotency_conflict" };
					const row = tx.get<DirectRun>(
						"SELECT * FROM executive_direct_runs WHERE scope=? AND thread=? AND generation=? AND state='direct' ORDER BY started_ms LIMIT 1",
						grant.projectId,
						grant.threadId,
						grant.generation ?? 0,
					);
					if (!row) return prior ? { receipt: conflict } : {};
					const spent = exhausted(row, now);
					if (spent) return { receipt: handoff(tx, row, now, spent) };
					tx.run("UPDATE executive_direct_runs SET calls=calls+1 WHERE id=?", row.id);
					if (prior) return { receipt: charge(tx, row, now, conflict, row.calls + 1) };
					tx.run(
						"INSERT INTO connector_call_receipts(run,id,digest) VALUES(?,?,?)",
						row.id,
						id,
						digest,
					);
					return { run: row.id };
				},
			)
			.pipe(Effect.mapError(fail));
		if (reservation.receipt) {
			if (reservation.cached) {
				const current = yield* audienceCheck;
				if (current.state !== "authorized") return current;
			}
			return reservation.receipt;
		}
		const runId = reservation.run;
		if (!runId) return yield* work;
		const value = yield* work.pipe(
			Effect.catch(() =>
				Effect.succeed({ state: "denied", reason: "invalid_or_unauthorized_request" }),
			),
		);
		const at = yield* Clock.currentTimeMillis;
		return yield* db
			.writeImmediate((tx) => {
				const row = tx.get<DirectRun>("SELECT * FROM executive_direct_runs WHERE id=?", runId);
				if (!row) throw fail();
				const receipt = charge(tx, row, at, value);
				tx.run(
					"UPDATE connector_call_receipts SET result=? WHERE run=? AND id=?",
					canonicalJson(receipt),
					row.id,
					id,
				);
				return receipt;
			})
			.pipe(Effect.mapError(fail));
	});
}

export function directOperation(
	home: string,
	policy: Pick<PolicyServiceApi, "evaluateExecutive" | "spend">,
	store: HostStoreWorkerService,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	op: string,
	args: Record<string, unknown>,
	remote: SourceTransport,
	requestId: string,
	connectors?: ExecutiveConnectors,
) {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const at = () => clock.currentTimeMillisUnsafe();
		const now = at();
		const scope = grant.projectId;
		if (
			grant.seat === "mission" &&
			args.run === undefined &&
			(op === "effect_receipts" || op === "mission_effect")
		) {
			const row = yield* db
				.readQueryOnly((tx) =>
					tx.get<{ id: string }>(
						"SELECT id FROM executive_direct_runs WHERE scope=? AND mission_thread=? AND state='mission'",
						scope,
						grant.threadId,
					),
				)
				.pipe(Effect.mapError(fail));
			if (!row) return yield* fail();
			args = { ...args, run: row.id };
		}
		if (op === "prepare_commit") {
			const terms = yield* decode(
				Schema.Struct({ run: Key, message: Schema.NonEmptyString.check(Schema.isMaxLength(1024)) }),
				args,
			);
			const live = (row: DirectRun) => row.state === "direct" && row.deadline_ms > at();
			const cause = yield* db
				.readQueryOnly((tx) => {
					const row = currentRun(tx, grant, terms.run, op);
					if (!requestsAllChangesCommit(row.brief) || !live(row) || row.host !== grant.hostId)
						throw fail();
					return row.cause;
				})
				.pipe(Effect.mapError(fail));
			const cwd = yield* workspace(store, grant);
			if (!cwd) return yield* fail();
			const action = yield* Effect.tryPromise({
				try: () => prepareWorkspaceCommit(join(cwd, "workspace"), terms.message),
				catch: (e) =>
					new HostCallError({
						code: "invalid",
						message: e instanceof Error ? e.message : "Commit preparation failed.",
					}),
			});
			yield* db
				.writeImmediate((tx) => {
					const row = currentRun(tx, grant, terms.run, op);
					if (!live(row) || row.cause !== cause) throw fail();
					tx.run(
						"INSERT OR IGNORE INTO prepared_commits VALUES(?,?,?)",
						row.id,
						sha256Hex(canonicalJson(action)),
						cause,
					);
				})
				.pipe(Effect.mapError(fail));
			return { action, run: terms.run, ownerSubmission: cause };
		}
		if (op === "fast_path_open" || op === "effect_authorize" || op === "effect_revoke") {
			const ref = yield* decode(OwnerSubmissionRef, args.owner_submission_ref);
			const [source] = yield* scopedSourceQuery(store, db, grant, op, ref, remote);
			if (
				!source?.objective ||
				canonicalJson(ref) !== canonicalJson(source.submission) ||
				source.objective.operation !== op
			)
				return yield* fail();
			const terms =
				op === "fast_path_open"
					? yield* decode(Run, args.terms)
					: yield* decode(Approval, args.terms);
			if (
				source.objective.target !== (terms.thread ?? scope) ||
				source.objective.payloadDigest !== sha256Hex(canonicalJson({ scope, terms }))
			)
				return yield* fail();
			return yield* db
				.writeImmediate((tx) => {
					verifyHome(tx, grant, op);
					const seat = tx.get<{
						seat_id: string;
						thread_id: string;
						generation: number;
						host_id: string;
						epoch: number;
					}>(
						"SELECT s.thread_id,s.seat_id,s.generation,p.host_id,p.epoch FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.role IN ('ops','mission') AND (?=0 OR s.role='ops') AND s.active=1 AND (? IS NULL OR s.thread_id=?)",
						scope,
						Number(op === "fast_path_open"),
						terms.thread ?? null,
						terms.thread ?? null,
					);
					if (!seat) throw fail();
					const cause = sha256Hex(canonicalJson([scope, ref]));
					if ("durationMs" in terms) {
						if (tx.get("SELECT 1 FROM executive_direct_runs WHERE cause=?", cause))
							return { run: cause, thread: seat.thread_id };
						expireDirect(tx, scope, now);
						if (
							tx.get(
								"SELECT 1 FROM executive_direct_runs WHERE scope=? AND seat_id=? AND generation=? AND state='direct'",
								scope,
								seat.seat_id,
								seat.generation,
							)
						)
							throw new HostCallError({
								code: "busy",
								message: "This seat already has an active Direct run.",
							});
						tx.run(
							"INSERT INTO executive_direct_runs(id,scope,thread,seat_id,generation,cause,deadline_ms,started_ms,brief,host,epoch,mission,mission_thread,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'direct') ON CONFLICT(cause) DO NOTHING",
							cause,
							scope,
							seat.thread_id,
							seat.seat_id,
							seat.generation,
							cause,
							now + terms.durationMs,
							now,
							terms.brief,
							seat.host_id,
							seat.epoch,
							encodeUlidAt(now),
							`thr_${encodeUlidAt(now)}`,
						);
						return { run: cause, thread: seat.thread_id };
					}
					if (terms.generation !== seat.generation) throw fail();
					if (op === "effect_revoke") {
						if (
							!tx.run(
								"UPDATE executive_capabilities SET revoked=1 WHERE scope=? AND effect_key=? AND digest=?",
								scope,
								terms.effectKey,
								termsDigest(scope, terms),
							).changes
						)
							throw fail();
					} else if (!authorizeEffectCapability(tx, scope, terms, cause, now)) throw fail();
					return {
						effectKey: terms.effectKey,
						disposition: op === "effect_revoke" ? "revoked" : "authorized",
					};
				})
				.pipe(Effect.mapError(fail));
		}
		const run = yield* decode(Key, args.run);
		if (op === "fast_path_finish")
			return yield* db
				.writeImmediate((tx) => {
					reconcileDirectRuns(tx, scope, now);
					const row = currentRun(tx, grant, run, op);
					if (
						row.state !== "direct" ||
						now >= row.deadline_ms ||
						tx.get(
							"SELECT 1 FROM executive_effects WHERE run=? AND state IN ('unknown','held')",
							run,
						)
					)
						return handoff(tx, row, now, now >= row.deadline_ms ? "deadline" : "unknown");
					tx.run("UPDATE executive_direct_runs SET state='complete' WHERE id=?", run);
					return { disposition: "complete", run };
				})
				.pipe(Effect.mapError(fail));
		if (op === "effect_receipts") {
			const after = yield* decode(
				Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
				args.after ?? 0,
			);
			return yield* db
				.readQueryOnly((tx) => {
					const row = currentRun(tx, grant, run, op);
					return {
						run: row.id,
						state: row.state,
						...(row.state === "mission" ? { missionThreadId: row.mission_thread } : {}),
						calls: row.calls,
						returnedBytes: row.returned_bytes,
						effects: tx
							.all<{
								cursor: number;
								effectKey: string;
								state: string;
								digest: string;
								bytes: number;
								result: string | null;
								domain: typeof Domain.Type | null;
							}>(
								"SELECT e.rowid AS cursor,e.effect_key AS effectKey,e.state,e.digest,e.bytes,e.result,coalesce(c.domain,json_extract(h.action,'$.connector.domain')) AS domain FROM executive_effects e LEFT JOIN connector_effect_routes c USING(scope,effect_key) LEFT JOIN held_connector_approvals h USING(scope,effect_key) WHERE e.run=? AND e.rowid>? ORDER BY e.rowid LIMIT 8",
								run,
								after,
							)
							.map(({ result, domain, ...row }) =>
								domain && !connectors?.permitsReceipt(scope, domain, [grant.seat])
									? { cursor: row.cursor, state: "unavailable" }
									: { ...row, ...(result ? { result: summarize(result, 4096) } : {}) },
							),
					};
				})
				.pipe(Effect.mapError(fail));
		}
		const direct = op === "fast_path";
		const rawDigest = sha256Hex(canonicalJson(args));
		const reserve = yield* db
			.writeImmediate((tx) => {
				reconcileDirectRuns(tx, scope, now);
				const row = currentRun(tx, grant, run, op);
				const spent = direct && exhausted(row, now);
				if (spent) return { receipt: handoff(tx, row, now, spent) };
				const seen = direct
					? tx.get<{ digest: string }>(
							"SELECT digest FROM executive_direct_calls WHERE run=? AND request_id=?",
							run,
							requestId,
						)
					: undefined;
				const conflict = !!seen && seen.digest !== rawDigest;
				if (direct && !seen)
					tx.run("INSERT INTO executive_direct_calls VALUES(?,?,?)", run, requestId, rawDigest);
				if (direct && (!seen || conflict))
					tx.run("UPDATE executive_direct_runs SET calls=calls+1 WHERE id=?", run);
				const respond = (receipt: Record<string, unknown>) => ({
					receipt:
						direct && (!seen || conflict) ? charge(tx, row, now, receipt, row.calls + 1) : receipt,
				});
				const parsed = Schema.decodeUnknownOption(Call)(args, { onExcessProperty: "error" });
				if (parsed._tag === "None" || parsed.value.run !== run)
					return respond(denied("invalid_arguments"));
				const call = parsed.value;
				const connector = "connector" in call.action ? call.action.connector : undefined;
				if (unsupportedEffect(call.action)) return respond(denied("unsupported_action"));
				if (connector && canonicalJson(call.action) !== canonicalJson(connectorAction(connector)))
					return respond(denied("invalid_connector_terms"));
				const binding = {
					scope,
					thread: grant.threadId,
					generation: grant.generation ?? 0,
					key: call.effectKey,
					action: call.action,
				};
				const digest = executiveEffectDigest(binding);
				if (conflict) return respond(denied("idempotency_conflict"));
				const prior = tx.get<{ digest: string; state: string; result: string | null; run: string }>(
					"SELECT * FROM executive_effects WHERE scope=? AND effect_key=?",
					scope,
					call.effectKey,
				);
				if ((!prior || prior.state === "held") && spendHeld(tx, grant.threadId, call.action.op))
					return respond({
						effectKey: call.effectKey,
						state: "held",
						result: { reason: "mission_spend_on_hold" },
					});
				if (prior) {
					const original = direct
						? digest
						: executiveEffectDigest({ ...binding, thread: row.thread, generation: row.generation });
					if (prior.run !== call.run || (prior.digest !== digest && prior.digest !== original))
						return respond(denied("idempotency_conflict"));
					if (connector && !connectors?.permitsReceipt(scope, connector.domain, [grant.seat]))
						return respond({
							state: "unavailable",
							reason: "Enroll this source for the requested audience.",
						});
					if (prior.state !== "held")
						return respond({
							state: prior.state,
							effectKey: call.effectKey,
							...(prior.result
								? { result: direct ? JSON.parse(prior.result) : summarize(prior.result, MAX_BYTES) }
								: {}),
						});
					tx.run(
						"UPDATE executive_effects SET state='unknown',digest=?,result=NULL,bytes=0 WHERE scope=? AND effect_key=? AND state='held'",
						digest,
						scope,
						call.effectKey,
					);
				} else
					tx.run(
						"INSERT INTO executive_effects(scope,effect_key,run,digest,state) VALUES(?,?,?,?,'unknown')",
						scope,
						call.effectKey,
						call.run,
						digest,
					);
				if (connector) {
					tx.run(
						"INSERT OR IGNORE INTO connector_effect_routes(scope,effect_key,domain) VALUES(?,?,?)",
						scope,
						call.effectKey,
						connector.domain,
					);
					if (call.action.op === "spend")
						tx.run(
							"INSERT INTO connector_payment_origins VALUES(?,?,?) ON CONFLICT(scope,effect_key) DO UPDATE SET host=excluded.host",
							scope,
							call.effectKey,
							grant.hostId,
						);
				}
				return {
					call,
					binding,
					quote: connector,
					wasHeld: prior?.state === "held",
					cap: capability(tx, scope, call.effectKey),
					host: direct ? row.host : grant.actorPlacement?.hostId,
				};
			})
			.pipe(Effect.mapError(fail));
		if ("receipt" in reserve) return reserve.receipt;
		const { call, binding, quote } = reserve;
		const action = call.action;
		const record = (tx: SqliteSyncTx, state: string, result: object, guard = "") => {
			const payload = { state, effectKey: call.effectKey, result };
			tx.run(
				"UPDATE executive_effects SET state=?,result=?,bytes=? WHERE scope=? AND effect_key=?" +
					guard,
				state,
				canonicalJson(result),
				size(payload),
				scope,
				call.effectKey,
			);
			return payload;
		};
		const permits = (tx: SqliteReadSyncTx, time: number) =>
			(action.op !== "git_commit" ||
				!!tx.get(
					"SELECT 1 FROM approved_commit_runs WHERE scope=? AND effect_key=? AND run=?",
					scope,
					call.effectKey,
					call.run,
				)) &&
			(!tx.get("SELECT 1 FROM lecture_reservations WHERE effect_key=?", call.effectKey) ||
				lecturePermitted(tx, scope, call.effectKey, grant.homeEpoch, time)) &&
			!spendHeld(tx, grant.threadId, action.op) &&
			executiveFloor(binding, capability(tx, scope, call.effectKey), time) === "allow";
		const checkpoint = yield* policy
			.evaluateExecutive(binding, reserve.cap)
			.pipe(Effect.mapError(fail));
		const runs = checkpoint.decision.action === "run";
		let delivery: Promise<{ state: string; result: Record<string, unknown> }> | undefined;
		const dispatch = yield* Effect.ensuring(
			Effect.gen(function* () {
				yield* missionPhase("after:executive-policy", call.effectKey);
				const fresh =
					quote && runs && connectors
						? yield* connectors.prepare(
								scope,
								{
									domain: quote.domain,
									operation: quote.operation,
									target: quote.target,
									body: quote.body,
									recipients: quote.recipients,
								},
								[grant.seat],
							)
						: undefined;
				if (fresh) yield* missionPhase("after:connector-refresh", call.effectKey);
				const cwd = yield* workspace(store, grant);
				const scan =
					cwd && reserve.host === grant.hostId && action.op === "git_commit" && runs
						? yield* Effect.promise(() =>
								scanCommitTree(join(cwd, "workspace"), action.tree, action.message).then(
									(tree) => ({ tree, error: "" }),
									(err) => ({
										tree: "",
										error: err instanceof Error ? err.message : "Tree inspection failed.",
									}),
								),
							)
						: undefined;
				return yield* db
					.writeImmediate((tx) => {
						const row = currentRun(tx, grant, call.run, op);
						const lapsed = () => direct && (row.state !== "direct" || at() >= row.deadline_ms);
						const auth = () => {
							if (lapsed() || !permits(tx, at())) throw fail();
						};
						if (quote && fresh?.state === "human_required")
							recordConnectorHandoff(tx, scope, quote, call.effectKey, String(fresh.reason), at());
						if (lapsed()) {
							tx.run(
								"UPDATE executive_effects SET state=? WHERE scope=? AND effect_key=?",
								reserve.wasHeld && quote ? "held" : "denied",
								scope,
								call.effectKey,
							);
							const result = handoff(tx, row, at(), "deadline");
							if (row.state === "mission" && reserve.wasHeld && quote)
								transferHeldConnectorDecisions(tx, scope, at(), row.id);
							return result;
						}
						const remainingMs = direct ? row.deadline_ms - at() : 10000;
						let result: object, state: string;
						if (!runs || !permits(tx, at())) {
							result = { reason: "needs_owner" };
							state = "held";
							if (quote)
								tx.run(
									"INSERT INTO held_connector_approvals(scope,effect_key,action) VALUES(?,?,?) ON CONFLICT DO NOTHING",
									scope,
									call.effectKey,
									canonicalJson(action),
								);
						} else
							try {
								if (quote) {
									if (
										!connectors ||
										fresh?.state !== "prepared" ||
										quote.expiresMs <= at() ||
										canonicalJson(fresh.quote) !== canonicalJson(quote)
									) {
										result = {
											reason:
												fresh?.state === "human_required" || fresh?.state === "unavailable"
													? fresh.state
													: "stale_quote",
										};
										state = "failed";
									} else {
										tx.run(
											"INSERT INTO connector_effect_routes VALUES(?,?,?,?) ON CONFLICT(scope,effect_key) DO UPDATE SET policy_key=excluded.policy_key WHERE connector_effect_routes.domain=excluded.domain",
											scope,
											call.effectKey,
											quote.domain,
											checkpoint.paymentEffectKey ?? null,
										);
										tx.run(
											"INSERT OR IGNORE INTO connector_executors VALUES(?,?,?)",
											scope,
											call.effectKey,
											binding.thread,
										);
										delivery = connectors.commit(
											scope,
											quote,
											call.effectKey,
											executiveEffectDigest(binding),
											remainingMs,
											[grant.seat],
										);
										return { state: "unknown", effectKey: call.effectKey };
									}
								} else if (
									action.op === "spend" ||
									action.op === "send_message" ||
									action.op === "disclose"
								) {
									delivery = deliverExecutiveEffect(home, binding, auth, remainingMs);
									return { state: "unknown", effectKey: call.effectKey };
								} else {
									if (!cwd || reserve.host !== grant.hostId) throw fail();
									if (scan?.error) throw new Error(scan.error);
									result = executeWorkspaceGit(join(cwd, "workspace"), action, auth, scan?.tree);
									state = "committed";
									channel("hudson.mission.phase").publish({
										stage: "after:direct-effect",
										requestId: call.effectKey,
									});
								}
							} catch (e) {
								result = { reason: e instanceof Error ? e.message : "Operation failed." };
								state = "failed";
							}
						const payload = record(tx, state, result);
						if (state === "held" && quote && call.requestApproval)
							openHeldConnectorDecision(tx, scope, call.effectKey, grant.actorId, at());
						if (!direct) return { ...payload, result: summarize(canonicalJson(result), MAX_BYTES) };
						return charge(tx, row, at(), payload);
					})
					.pipe(Effect.mapError(fail));
			}),
			Effect.suspend(() =>
				checkpoint.paymentEffectKey && !delivery
					? policy.spend.settle(checkpoint.paymentEffectKey, "failed").pipe(Effect.orDie)
					: Effect.void,
			),
		);
		const pendingDelivery = delivery;
		if (!pendingDelivery) return dispatch;
		const confirmed = yield* Effect.promise(() => pendingDelivery);
		if (checkpoint.paymentEffectKey)
			yield* policy.spend
				.applySettlement(
					{
						thread: binding.thread,
						conversation: 0,
						task: 0,
						effectKey: checkpoint.paymentEffectKey,
						settlement:
							confirmed.state === "committed"
								? { kind: "done", receipt: confirmed.result }
								: confirmed.state === "failed"
									? { kind: "failed", reason: "Destination refused before committing." }
									: { kind: "unknown", reason: "Destination receipt missing." },
					},
					true,
				)
				.pipe(Effect.mapError(fail));
		return yield* db
			.writeImmediate((tx) => {
				if (
					quote &&
					confirmed.state === "failed" &&
					confirmed.result.disposition === "human_required"
				)
					recordConnectorHandoff(
						tx,
						scope,
						quote,
						call.effectKey,
						String(confirmed.result.reason),
						at(),
					);
				const payload = record(tx, confirmed.state, confirmed.result, " AND state='unknown'");
				if (!direct) return payload;
				const row = tx.get<DirectRun>("SELECT * FROM executive_direct_runs WHERE id=?", call.run);
				if (!row) throw fail();
				return charge(tx, row, at(), payload);
			})
			.pipe(Effect.mapError(fail));
	});
}
