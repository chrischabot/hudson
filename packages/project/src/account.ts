import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { MISSION_OPERATIONS } from "@hudson/protocol/executive";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { openDecisionSync, proposalReceipt } from "./decision-proposals.ts";
import { applyReversibleDefaultSync } from "./decisions.ts";
import { principalCommand, verifyReservedRequest } from "./executive-grants.ts";
import {
	type ApplyRequest,
	answerDecisionRequestSync,
	type ProjectHomeOptions,
	settleMemoryWrite,
	verifyProjectGrantToken,
} from "./home.ts";
import { executiveMemoryWrite, memoryAuthority } from "./memory-commands.ts";
import { applyMissionCommand, requireActorPlacement } from "./missions.ts";
import {
	buildBoundedPhoneShell,
	compareDirectoryAuthority,
	type DirectoryPublicationBatch,
	type PhoneProjectShell,
	partitionPhoneShellPublication,
} from "./projection.ts";
import { makeProjectRefusal, type ProjectRefusalReceipt, RefusalSignal } from "./refusals.ts";
import {
	invalidateDeletionWatermark,
	openAccountDatabase,
	type ProjectStorageError,
	persistDeletionWatermark,
	runSyncSavepointOutcome,
} from "./storage.ts";

const PROJECT_RECOVERY_WINDOW_MS = 30 * 86_400_000;

class AccountHomeFailure extends Schema.TaggedError<AccountHomeFailure>()("AccountHomeFailure", {
	code: Schema.Literals(["storage_error", "not_bootstrapped"]),
	message: Schema.String,
}) {}

export interface AccountBootstrapInput {
	readonly accountId: string;
	readonly chiefThreadId: string;
	readonly chiefHostId: string;
	readonly ownerName: string;
	readonly timezone: string;
	readonly replace?: { readonly ownerName?: string; readonly timezone?: string };
}

interface AccountBootstrapResult {
	readonly accountId: string;
	readonly chiefThreadId: string;
	readonly chiefHostId: string;
	readonly ownerName: string;
	readonly timezone: string;
	readonly alreadyBootstrapped: boolean;
}

export interface CreateProjectInput {
	readonly requestId: string;
	readonly callerId: string;
	readonly projectId: string;
	readonly name: string;
	readonly goal?: string;
	readonly homeHostId: string;
	readonly attentionCount?: number;
	readonly headline?: string;
}

interface DirectoryProjectRecord {
	readonly projectId: string;
	readonly name: string;
	readonly goal: string;
	readonly status: "active" | "paused" | "archived" | "deleted";
	readonly homeHostId: string;
	readonly homeEpoch: number;
	readonly sourceSeq: number;
	readonly shellRevision: number;
	readonly richRevision: number;
	readonly shell: PhoneProjectShell;
	readonly dirPutPending: boolean;
	readonly dirAckedSeq: number;
	readonly deletedAt: number | null;
	readonly recoveryUntil: number | null;
}

type AccountOutcome<A> =
	| {
			readonly status: "ok";
			readonly replayed: boolean;
			readonly value: A;
			readonly opSeq?: number;
	  }
	| ProjectRefusalReceipt;

export interface AccountHomeService {
	readonly connection: SqliteConnection;
	readonly applyMission: (
		request: ApplyRequest,
	) => Effect.Effect<AccountOutcome<Record<string, unknown>>, AccountHomeFailure>;
	readonly bootstrap: (
		input: AccountBootstrapInput,
	) => Effect.Effect<AccountBootstrapResult, AccountHomeFailure>;
	readonly createProject: (
		input: CreateProjectInput,
	) => Effect.Effect<AccountOutcome<DirectoryProjectRecord>, AccountHomeFailure>;
	readonly setProjectStatus: (input: {
		readonly requestId: string;
		readonly callerId: string;
		readonly callerSeat: "owner" | "chief" | "manager" | "staff";
		readonly projectId: string;
		readonly action: "pause" | "resume" | "archive" | "delete" | "recover";
	}) => Effect.Effect<AccountOutcome<DirectoryProjectRecord>, AccountHomeFailure>;
	readonly updateDirectoryAuthority: (input: {
		readonly projectId: string;
		readonly homeHostId: string;
		readonly homeEpoch: number;
		readonly sourceSeq: number;
		readonly sourceKind: "home" | "rich" | "shell";
		readonly status?: "active" | "paused" | "archived" | "deleted";
		readonly headline?: string;
		readonly attentionCount?: number;
	}) => Effect.Effect<
		{ readonly applied: boolean; readonly record: DirectoryProjectRecord },
		AccountHomeFailure
	>;
	readonly ackDirectoryPut: (
		projectId: string,
		ackedSeq: number,
	) => Effect.Effect<boolean, AccountHomeFailure>;
	readonly listProjects: (options?: {
		readonly includeDeleted?: boolean;
	}) => Effect.Effect<readonly DirectoryProjectRecord[], AccountHomeFailure>;
	readonly publishPhoneShellBatches: () => Effect.Effect<
		readonly DirectoryPublicationBatch[],
		AccountHomeFailure
	>;
}

interface RawDirectoryRow {
	readonly project_id: string;
	readonly name: string;
	readonly goal: string;
	readonly status: "active" | "paused" | "archived" | "deleted";
	readonly home_host_id: string;
	readonly home_epoch: number;
	readonly source_seq: number;
	readonly shell_revision: number;
	readonly rich_revision: number;
	readonly shell_json: string;
	readonly dir_put_pending: number;
	readonly dir_acked_seq: number;
	readonly deleted_at: number | null;
	readonly recovery_until: number | null;
}

function toDirectoryRecord(row: RawDirectoryRow): DirectoryProjectRecord {
	return {
		projectId: row.project_id,
		name: row.name,
		goal: row.goal,
		status: row.status,
		homeHostId: row.home_host_id,
		homeEpoch: row.home_epoch,
		sourceSeq: row.source_seq,
		shellRevision: row.shell_revision,
		richRevision: row.rich_revision,
		shell: JSON.parse(row.shell_json) as PhoneProjectShell,
		dirPutPending: row.dir_put_pending === 1,
		dirAckedSeq: row.dir_acked_seq,
		deletedAt: row.deleted_at,
		recoveryUntil: row.recovery_until,
	};
}

function mapStorageFailure(err: ProjectStorageError): AccountHomeFailure {
	return new AccountHomeFailure({ code: "storage_error", message: err.message });
}

function normalizeProjectGoal(name: string, goal?: string): string {
	const trimmedGoal = (goal ?? "").trim();
	if (trimmedGoal.length > 0) return trimmedGoal;
	const trimmedName = name.trim();
	if (trimmedName.length === 0) {
		throw new RefusalSignal("goal_required", {
			detail: "Project name or goal must be non-empty.",
		});
	}
	return `Deliver ${trimmedName}`;
}

function accountDecision(
	tx: SqliteSyncTx,
	r: ApplyRequest,
	nowMs: number,
): Record<string, unknown> {
	if (r.grant.seat !== "owner" && r.grant.seat !== "chief") throw new RefusalSignal("wrong_seat");
	if (r.op === "decision_open" || r.op === "decision_propose") {
		return proposalReceipt(openDecisionSync(tx, r, nowMs, "owner"));
	}
	if (r.op === "decision_default") {
		const d = applyReversibleDefaultSync(tx, String(r.args.decisionId), nowMs);
		return { decisionId: d.id, state: d.state, version: d.version };
	}
	return answerDecisionRequestSync(tx, r, nowMs);
}
export function makeAccountHomeService(
	conn: SqliteConnection,
	options: ProjectHomeOptions = {},
): AccountHomeService {
	const digestOf = (value: unknown): string =>
		hexEncode(sha256(new TextEncoder().encode(canonicalJson(value))));

	return {
		connection: conn,
		applyMission: (request) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const key = options.grantVerifyKey;
				const decisionOp = [
					"decision_open",
					"decision_propose",
					"decision_answer",
					"decision_default",
				].includes(request.op);
				const principalOp = ["executive_principal_set", "executive_principal_revoke"].includes(
					request.op,
				);
				if (
					!key ||
					!request.grantToken ||
					(request.op !== "memory_write" &&
						!decisionOp &&
						!principalOp &&
						!MISSION_OPERATIONS.has(request.op))
				)
					return makeProjectRefusal("invalid_grant");
				const binding = yield* conn
					.readQueryOnly((tx) =>
						tx.get<{ account_id: string; chief_host_id: string; home_epoch: number }>(
							"SELECT account_id,chief_host_id,home_epoch FROM account_meta WHERE status='active' LIMIT 1",
						),
					)
					.pipe(
						Effect.mapError(
							(err) => new AccountHomeFailure({ code: "storage_error", message: err.message }),
						),
					);
				if (!binding) return makeProjectRefusal("invalid_grant");
				const token = request.grantToken;
				const claims = yield* Effect.tryPromise(() =>
					verifyProjectGrantToken(token, key, {
						expectedAudience: `hudson:account:${binding.account_id}`,
						...(options.expectedIssuer ? { expectedIssuer: options.expectedIssuer } : {}),
						...(options.grantAlgorithms ? { algorithms: options.grantAlgorithms } : {}),
						nowMs,
					}),
				).pipe(Effect.orElseSucceed(() => null));
				if (
					!claims ||
					claims.projectId !== binding.account_id ||
					claims.hostId !== binding.chief_host_id ||
					claims.homeEpoch !== binding.home_epoch ||
					!claims.allowedOps.includes(request.op)
				)
					return makeProjectRefusal("invalid_grant");
				const res = yield* runSyncSavepointOutcome(
					conn,
					"account_mission",
					(tx): AccountOutcome<Record<string, unknown>> => {
						if (
							!tx.get(
								"SELECT 1 FROM account_meta WHERE account_id=? AND chief_host_id=? AND status='active' AND home_epoch=?",
								claims.projectId,
								claims.hostId,
								claims.homeEpoch,
							)
						)
							throw new RefusalSignal("invalid_grant");
						const verified = { ...request, grant: claims };
						if (request.op === "memory_write") memoryAuthority(tx, claims, request.op);
						else if (!principalOp && !(decisionOp && claims.seat === "owner"))
							requireActorPlacement(tx, claims, request.op);
						verifyReservedRequest(tx, verified);
						const receiptKey = `req:${request.requestId}`;
						const caller = digestOf([claims.actorId, claims.threadId, claims.seat]);
						const call = digestOf([request.op, request.args]);
						const prior = tx.get<{
							response_json: string;
							call_digest: string;
							caller_digest: string;
							op_seq: number;
						}>("SELECT * FROM account_receipts WHERE idempotency_key=?", receiptKey);
						if (prior) {
							if (prior.caller_digest !== caller || prior.call_digest !== call)
								throw new RefusalSignal("idempotency_conflict");
							return {
								status: "ok",
								replayed: true,
								value: JSON.parse(prior.response_json),
								opSeq: prior.op_seq,
							};
						}
						const executed = decisionOp
							? { result: accountDecision(tx, verified, nowMs) }
							: request.op === "memory_write"
								? { result: executiveMemoryWrite(tx, verified, nowMs) }
								: principalOp
									? { result: principalCommand(tx, verified, nowMs) }
									: applyMissionCommand(tx, verified, nowMs);
						if (request.op === "memory_write" && request.args.action === "forget")
							invalidateDeletionWatermark(conn);
						tx.run(
							"INSERT INTO account_receipts(idempotency_key,request_id,caller_digest,call_digest,op,status,response_json,created_at) VALUES(?,?,?,?,?,'ok',?,?)",
							receiptKey,
							request.requestId,
							caller,
							call,
							request.op,
							canonicalJson(executed.result),
							nowMs,
						);
						const receiptRow = tx.get<{ op_seq: number }>(
							"SELECT op_seq FROM account_receipts WHERE idempotency_key=?",
							receiptKey,
						);
						if (!receiptRow) {
							throw new Error(`Missing inserted account_receipts row '${receiptKey}'.`);
						}
						const opSeq = receiptRow.op_seq;
						return { status: "ok", replayed: false, value: executed.result, opSeq };
					},
				).pipe(Effect.mapError(mapStorageFailure));
				const response = res.ok ? res.value : res.refusal;
				if (response.status !== "ok") return response;
				const settled = yield* settleMemoryWrite(conn, { ...request, grant: claims }).pipe(
					Effect.mapError(mapStorageFailure),
				);
				return settled ? { ...response, value: { ...response.value, ...settled } } : response;
			}),
		bootstrap: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const outcome = yield* runSyncSavepointOutcome(conn, "account_bootstrap", (tx) => {
					if (tx.get("SELECT 1 FROM account_meta WHERE account_id<>?", input.accountId))
						throw new RefusalSignal("out_of_scope");
					const existing = tx.get<{
						readonly account_id: string;
						readonly chief_thread_id: string;
						readonly chief_host_id: string;
						readonly owner_name: string;
						readonly timezone: string;
					}>("SELECT * FROM account_meta WHERE account_id = ?", input.accountId);
					if (existing) {
						const ownerName = input.replace?.ownerName ?? existing.owner_name;
						const timezone = input.replace?.timezone ?? existing.timezone;
						if (ownerName !== existing.owner_name || timezone !== existing.timezone)
							tx.run(
								"UPDATE account_meta SET owner_name=?,timezone=?,version=version+1,op_seq=op_seq+1,updated_at=? WHERE account_id=?",
								ownerName,
								timezone,
								nowMs,
								input.accountId,
							);
						return {
							accountId: existing.account_id,
							chiefThreadId: existing.chief_thread_id,
							chiefHostId: existing.chief_host_id,
							ownerName,
							timezone,
							alreadyBootstrapped: true,
						};
					}
					tx.run(
						`INSERT INTO account_meta(
							account_id, chief_thread_id, chief_host_id, owner_name, timezone, version, op_seq,created_at, updated_at
						) VALUES(?, ?, ?, ?, ?, 1, max(1,(SELECT coalesce(max(op_seq),0) FROM account_receipts)),?, ?)`,
						input.accountId,
						input.chiefThreadId,
						input.chiefHostId,
						input.ownerName,
						input.timezone,
						nowMs,
						nowMs,
					);
					persistDeletionWatermark(conn);
					return {
						accountId: input.accountId,
						chiefThreadId: input.chiefThreadId,
						chiefHostId: input.chiefHostId,
						ownerName: input.ownerName,
						timezone: input.timezone,
						alreadyBootstrapped: false,
					};
				}).pipe(Effect.mapError(mapStorageFailure));
				if (!outcome.ok) {
					return yield* Effect.fail(
						new AccountHomeFailure({ code: "storage_error", message: outcome.refusal.detail }),
					);
				}
				return outcome.value;
			}),

		createProject: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const idempotencyKey = `acct:create:${input.requestId}`;
				const callerDigest = digestOf({ callerId: input.callerId });
				const callDigest = digestOf({
					op: "project_create",
					projectId: input.projectId,
					name: input.name,
					goal: input.goal ?? null,
					homeHostId: input.homeHostId,
				});
				const outcome = yield* runSyncSavepointOutcome(
					conn,
					"account_create_project",
					(tx): AccountOutcome<DirectoryProjectRecord> => {
						const prior = tx.get<{
							readonly caller_digest: string;
							readonly call_digest: string;
							readonly response_json: string;
						}>(
							"SELECT caller_digest, call_digest, response_json FROM account_receipts WHERE idempotency_key = ?",
							idempotencyKey,
						);
						if (prior) {
							if (prior.caller_digest !== callerDigest || prior.call_digest !== callDigest) {
								throw new RefusalSignal("idempotency_conflict");
							}
							const parsed = JSON.parse(prior.response_json) as DirectoryProjectRecord;
							return { status: "ok", replayed: true, value: parsed };
						}
						const goal = normalizeProjectGoal(input.name, input.goal);
						const existing = tx.get<RawDirectoryRow>(
							"SELECT * FROM account_directory WHERE project_id = ?",
							input.projectId,
						);
						if (existing) {
							throw new RefusalSignal("conflict", {
								detail: `Project ${input.projectId} already exists.`,
								current: { projectId: existing.project_id, status: existing.status },
							});
						}
						const bounded = buildBoundedPhoneShell({
							id: input.projectId,
							name: input.name.trim(),
							status: "active",
							homeHostId: input.homeHostId,
							homeEpoch: 1,
							sourceSeq: 1,
							shellRevision: 1,
							attentionCount: input.attentionCount ?? 0,
							headline: input.headline ?? goal,
						});
						const richJson = canonicalJson({
							projectId: input.projectId,
							name: input.name.trim(),
							goal,
							status: "active",
							richRevision: 1,
						});
						const dirPutJson = canonicalJson({
							t: "DIR_PUT",
							projectId: input.projectId,
							homeHostId: input.homeHostId,
							homeEpoch: 1,
							sourceSeq: 1,
							shell: bounded.shell,
						});
						tx.run(
							`INSERT INTO account_directory(
								project_id, name, goal, status, home_host_id, home_epoch, source_seq,
								shell_revision, rich_revision, shell_json, rich_json,
								dir_put_pending, dir_put_json, dir_acked_seq, deleted_at, recovery_until, updated_at
							) VALUES(?, ?, ?, 'active', ?, 1, 1, 1, 1, ?, ?, 1, ?, 0, NULL, NULL, ?)`,
							input.projectId,
							input.name.trim(),
							goal,
							input.homeHostId,
							bounded.json,
							richJson,
							dirPutJson,
							nowMs,
						);
						const row = tx.get<RawDirectoryRow>(
							"SELECT * FROM account_directory WHERE project_id = ?",
							input.projectId,
						);
						if (!row) {
							throw new Error(`Missing inserted account_directory row '${input.projectId}'.`);
						}
						const record = toDirectoryRecord(row);
						tx.run(
							`INSERT INTO account_receipts(
								idempotency_key, request_id, caller_digest, call_digest, op, status, response_json, created_at
							) VALUES(?, ?, ?, ?, 'project_create', 'ok', ?, ?)`,
							idempotencyKey,
							input.requestId,
							callerDigest,
							callDigest,
							canonicalJson(record),
							nowMs,
						);
						return { status: "ok", replayed: false, value: record };
					},
				).pipe(Effect.mapError(mapStorageFailure));
				return outcome.ok ? outcome.value : outcome.refusal;
			}),

		setProjectStatus: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const idempotencyKey = `acct:status:${input.requestId}`;
				const callerDigest = digestOf({ callerId: input.callerId, seat: input.callerSeat });
				const callDigest = digestOf({
					op: `project_${input.action}`,
					projectId: input.projectId,
				});
				const outcome = yield* runSyncSavepointOutcome(
					conn,
					"account_project_status",
					(tx): AccountOutcome<DirectoryProjectRecord> => {
						const prior = tx.get<{
							readonly caller_digest: string;
							readonly call_digest: string;
							readonly response_json: string;
						}>(
							"SELECT caller_digest, call_digest, response_json FROM account_receipts WHERE idempotency_key = ?",
							idempotencyKey,
						);
						if (prior) {
							if (prior.caller_digest !== callerDigest || prior.call_digest !== callDigest) {
								throw new RefusalSignal("idempotency_conflict");
							}
							return {
								status: "ok",
								replayed: true,
								value: JSON.parse(prior.response_json) as DirectoryProjectRecord,
							};
						}
						if (input.callerSeat !== "owner" && input.callerSeat !== "chief") {
							throw new RefusalSignal("wrong_seat", {
								detail: `Seat '${input.callerSeat}' cannot ${input.action} a project.`,
							});
						}
						const row = tx.get<RawDirectoryRow>(
							"SELECT * FROM account_directory WHERE project_id = ?",
							input.projectId,
						);
						if (!row) {
							throw new RefusalSignal("unknown_project", {
								detail: `Project ${input.projectId} not found.`,
							});
						}
						let nextStatus: "active" | "paused" | "archived" | "deleted" = row.status;
						let deletedAt = row.deleted_at;
						let recoveryUntil = row.recovery_until;

						if (input.action === "delete") {
							nextStatus = "deleted";
							deletedAt = nowMs;
							recoveryUntil = nowMs + PROJECT_RECOVERY_WINDOW_MS;
						} else if (input.action === "recover") {
							if (row.status !== "deleted") {
								throw new RefusalSignal("invalid_transition", {
									current: { projectId: row.project_id, status: row.status },
								});
							}
							if (row.recovery_until !== null && nowMs > row.recovery_until) {
								throw new RefusalSignal("project_deleted", {
									detail: "30-day recovery window has expired.",
									current: { recoveryUntil: row.recovery_until, nowMs },
								});
							}
							nextStatus = "active";
							deletedAt = null;
							recoveryUntil = null;
						} else {
							if (row.status === "deleted") {
								throw new RefusalSignal("project_deleted", {
									current: { projectId: row.project_id, status: row.status },
								});
							}
							nextStatus =
								input.action === "pause"
									? "paused"
									: input.action === "resume"
										? "active"
										: "archived";
						}

						const nextSeq = row.source_seq + 1;
						const nextShellRev = row.shell_revision + 1;
						const prevShell = JSON.parse(row.shell_json) as PhoneProjectShell;
						const bounded = buildBoundedPhoneShell({
							...prevShell,
							status: nextStatus,
							sourceSeq: nextSeq,
							shellRevision: nextShellRev,
						});
						const dirPutJson = canonicalJson({
							t: "DIR_PUT",
							projectId: row.project_id,
							homeHostId: row.home_host_id,
							homeEpoch: row.home_epoch,
							sourceSeq: nextSeq,
							shell: bounded.shell,
						});
						tx.run(
							`UPDATE account_directory
							 SET status = ?, source_seq = ?, shell_revision = ?, shell_json = ?,
								 dir_put_pending = 1, dir_put_json = ?, deleted_at = ?, recovery_until = ?, updated_at = ?
							 WHERE project_id = ?`,
							nextStatus,
							nextSeq,
							nextShellRev,
							bounded.json,
							dirPutJson,
							deletedAt,
							recoveryUntil,
							nowMs,
							row.project_id,
						);
						const updatedRow = tx.get<RawDirectoryRow>(
							"SELECT * FROM account_directory WHERE project_id = ?",
							row.project_id,
						);
						if (!updatedRow) {
							throw new Error(`Missing updated account_directory row '${row.project_id}'.`);
						}
						const updated = toDirectoryRecord(updatedRow);
						tx.run(
							`INSERT INTO account_receipts(
								idempotency_key, request_id, caller_digest, call_digest, op, status, response_json, created_at
							) VALUES(?, ?, ?, ?, ?, 'ok', ?, ?)`,
							idempotencyKey,
							input.requestId,
							callerDigest,
							callDigest,
							`project_${input.action}`,
							canonicalJson(updated),
							nowMs,
						);
						return { status: "ok", replayed: false, value: updated };
					},
				).pipe(Effect.mapError(mapStorageFailure));
				return outcome.ok ? outcome.value : outcome.refusal;
			}),

		updateDirectoryAuthority: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const outcome = yield* runSyncSavepointOutcome(conn, "account_dir_authority", (tx) => {
					const row = tx.get<RawDirectoryRow>(
						"SELECT * FROM account_directory WHERE project_id = ?",
						input.projectId,
					);
					if (!row) {
						throw new RefusalSignal("unknown_project");
					}
					const currentSourceKind: "home" | "rich" | "shell" =
						row.rich_revision === row.shell_revision && row.rich_revision > 0
							? "home"
							: row.rich_revision > row.shell_revision
								? "rich"
								: "shell";
					const cmp = compareDirectoryAuthority(
						{
							homeEpoch: input.homeEpoch,
							sourceSeq: input.sourceSeq,
							sourceKind: input.sourceKind,
						},
						{
							homeEpoch: row.home_epoch,
							sourceSeq: row.source_seq,
							sourceKind: currentSourceKind,
						},
					);
					if (cmp <= 0) {
						return { applied: false, record: toDirectoryRecord(row) };
					}
					const nextShellRev =
						input.sourceKind === "shell" || input.sourceKind === "home"
							? row.shell_revision + 1
							: row.shell_revision;
					const nextRichRev =
						input.sourceKind === "rich" || input.sourceKind === "home"
							? row.rich_revision + 1
							: row.rich_revision;
					const prevShell = JSON.parse(row.shell_json) as PhoneProjectShell;
					const nextStatus = input.status ?? row.status;
					const bounded = buildBoundedPhoneShell({
						...prevShell,
						status: nextStatus,
						homeHostId: input.homeHostId,
						homeEpoch: input.homeEpoch,
						sourceSeq: input.sourceSeq,
						shellRevision: nextShellRev,
						attentionCount: input.attentionCount ?? prevShell.attentionCount,
						headline: input.headline ?? prevShell.headline,
					});
					const dirPutJson = canonicalJson({
						t: "DIR_PUT",
						projectId: row.project_id,
						homeHostId: input.homeHostId,
						homeEpoch: input.homeEpoch,
						sourceSeq: input.sourceSeq,
						shell: bounded.shell,
					});
					tx.run(
						`UPDATE account_directory
						 SET status = ?, home_host_id = ?, home_epoch = ?, source_seq = ?,
							 shell_revision = ?, rich_revision = ?, shell_json = ?,
							 dir_put_pending = 1, dir_put_json = ?, updated_at = ?
						 WHERE project_id = ?`,
						nextStatus,
						input.homeHostId,
						input.homeEpoch,
						input.sourceSeq,
						nextShellRev,
						nextRichRev,
						bounded.json,
						dirPutJson,
						nowMs,
						row.project_id,
					);
					const updatedRow = tx.get<RawDirectoryRow>(
						"SELECT * FROM account_directory WHERE project_id = ?",
						row.project_id,
					);
					if (!updatedRow) {
						throw new Error(`Missing updated account_directory row '${row.project_id}'.`);
					}
					const updated = toDirectoryRecord(updatedRow);
					tx.run("UPDATE account_meta SET op_seq=op_seq+1");
					return { applied: true, record: updated };
				}).pipe(Effect.mapError(mapStorageFailure));
				if (!outcome.ok) {
					return yield* Effect.fail(
						new AccountHomeFailure({ code: "storage_error", message: outcome.refusal.detail }),
					);
				}
				return outcome.value;
			}),

		ackDirectoryPut: (projectId, ackedSeq) =>
			runSyncSavepointOutcome(conn, "account_dir_ack", (tx) => {
				if (!Number.isSafeInteger(ackedSeq) || ackedSeq < 0) {
					return false;
				}
				const row = tx.get<{ readonly source_seq: number }>(
					"SELECT source_seq FROM account_directory WHERE project_id = ?",
					projectId,
				);
				if (!row || ackedSeq > row.source_seq) {
					return false;
				}
				const res = tx.run(
					`UPDATE account_directory
					 SET dir_acked_seq = MAX(dir_acked_seq, ?),
						 dir_put_pending = CASE WHEN source_seq <= MAX(dir_acked_seq, ?) THEN 0 ELSE 1 END,
						 dir_put_json = CASE WHEN source_seq <= MAX(dir_acked_seq, ?) THEN NULL ELSE dir_put_json END
					 WHERE project_id = ?`,
					ackedSeq,
					ackedSeq,
					ackedSeq,
					projectId,
				);
				if (res.changes) tx.run("UPDATE account_meta SET op_seq=op_seq+1");
				return res.changes > 0;
			}).pipe(
				Effect.mapError(mapStorageFailure),
				Effect.map((outcome) => (outcome.ok ? outcome.value : false)),
			),

		listProjects: (options = {}) =>
			conn
				.readQueryOnly((tx) => {
					const rows = options.includeDeleted
						? tx.all<RawDirectoryRow>("SELECT * FROM account_directory ORDER BY project_id")
						: tx.all<RawDirectoryRow>(
								"SELECT * FROM account_directory WHERE status <> 'deleted' ORDER BY project_id",
							);
					return rows.map(toDirectoryRecord);
				})
				.pipe(
					Effect.mapError(
						(error) => new AccountHomeFailure({ code: "storage_error", message: error.message }),
					),
				),

		publishPhoneShellBatches: () =>
			conn
				.readQueryOnly((tx) => {
					const rows = tx.all<RawDirectoryRow>(
						"SELECT * FROM account_directory WHERE status <> 'deleted' ORDER BY project_id",
					);
					const shells = rows.map((r) => JSON.parse(r.shell_json) as PhoneProjectShell);
					return partitionPhoneShellPublication(shells);
				})
				.pipe(
					Effect.mapError(
						(error) => new AccountHomeFailure({ code: "storage_error", message: error.message }),
					),
				),
	};
}

export function openAccountHomeScoped(
	dbPath: string,
	options: ProjectHomeOptions = {},
): Effect.Effect<AccountHomeService, ProjectStorageError, Scope.Scope> {
	return Effect.gen(function* () {
		const conn = yield* openAccountDatabase(dbPath);
		return makeAccountHomeService(conn, options);
	});
}

export { makeProjectRefusal };
