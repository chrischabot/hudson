import { canonicalBytes, canonicalJson, type JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { MISSION_OPERATIONS } from "@hudson/protocol/executive";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { type JWTPayload, jwtVerify, SignJWT } from "jose";
import {
	createBoardThreadSync,
	enqueueProjectEffectSync,
	postToBoardSync,
	subscribeBoardThreadSync,
} from "./bus.ts";
import { resolveDecisionAuthority } from "./decision-authority.ts";
import { openDecisionSync, proposalReceipt } from "./decision-proposals.ts";
import {
	answerDecisionSync,
	applyReversibleDefaultSync,
	closeConsultationRoundSync,
	openConsultationRoundSync,
	openOrFoldDecisionSync,
	postConsultationPositionSync,
	withdrawDecisionSync,
} from "./decisions.ts";
import {
	advanceDutyRungSync,
	completeDutyRunSync,
	deferDutyRunSync,
	openDutyRunSync,
	registerDutySync,
} from "./duties.ts";
import { admitPrincipal, principalCommand, verifyReservedRequest } from "./executive-grants.ts";
import { type HomeReadView, homeViewRecords } from "./home-views.ts";
import { finishMemoryForget } from "./memory-dream.ts";
import { refreshMemoryMirrors } from "./memory-mirror.ts";
import { applyEscalationAnswer } from "./mission-sweeps.ts";
import { applyMissionCommand, requireActorPlacement } from "./missions.ts";
import {
	isAudienceVisible,
	type PageCursorBinding,
	type ProjectedPage,
	projectAudienceBoundedPage,
} from "./projection.ts";
import { makeProjectRefusal, type ProjectRefusalReceipt, RefusalSignal } from "./refusals.ts";
import { buildCharterRepinNotice } from "./roles.ts";
import {
	proposeSeatSync,
	recordSeatOfflineMissSync,
	type StaffSeatState,
	transitionSeatSync,
} from "./staff.ts";
import {
	invalidateDeletionWatermark,
	openProjectDatabase,
	type ProjectStorageError,
	persistDeletionWatermark,
	runSyncSavepointOutcome,
} from "./storage.ts";
import {
	assignWorkItemSync,
	checkWorkSeat,
	createWorkItemSync,
	getWorkItemOrThrow,
	ReviewVerdict,
	recordIndependentReviewSync,
	recordReviewDisputeSync,
	recordWorkUsageSync,
	runnerEvidenceAssignment,
	verifyEvidenceBytes,
} from "./work.ts";
import {
	assertWorkCloseReviewPolicySync,
	parseWorkReviewPolicy,
	setWorkReviewPolicySync,
} from "./work-policy.ts";
import { assignWorkReview, reviewAssignments, runnerReviewAssignment } from "./work-reviews.ts";

class HomeFailure extends Schema.TaggedError<HomeFailure>()("HomeFailure", {
	code: Schema.Literals(["storage_error", "queue_closed", "grant_crypto_error"]),
	message: Schema.String,
}) {}

class ReadFailure extends Schema.TaggedError<ReadFailure>()("ReadFailure", {
	code: Schema.Literals(["storage_error", "cursor_reset"]),
	message: Schema.String,
	reason: Schema.optionalKey(Schema.String),
}) {}

import {
	executiveMemoryWrite,
	type MemoryOriginProof,
	memoryAuthority,
	type OwnerObjectiveProof,
} from "./memory-commands.ts";
export interface ProjectGrantClaims {
	readonly ownerObjective?: OwnerObjectiveProof;
	readonly dreamContext?: string;
	readonly investigation?: { pass: string; cursor: number };
	readonly memoryOrigins?: readonly MemoryOriginProof[];
	readonly workspace?: string;
	readonly workBinding?: {
		readonly itemId: string;
		readonly revision: number;
		readonly runId: string;
		readonly reviewAssignment?: string;
		readonly reviewerMissionGeneration?: number;
		readonly authorMissionGeneration?: number;
	};
	readonly actorPlacement?: { readonly hostId: string; readonly epoch: number };
	readonly issuer: string;
	readonly actorId: string;
	readonly seat:
		| "owner"
		| "chief"
		| "manager"
		| "staff"
		| "errand"
		| "system"
		| "ops"
		| "mission"
		| "dream";
	readonly seatId?: string;
	readonly generation?: number;
	readonly threadId: string;
	readonly projectId: string;
	readonly hostId: string;
	readonly homeEpoch: number;
	readonly audience: readonly string[];
	readonly allowedOps: readonly string[];
	readonly expiresAtMs?: number;
}

export interface ApplyRequest {
	readonly requestId: string;
	readonly op: string;
	readonly args: Record<string, unknown>;
	readonly grant: ProjectGrantClaims;
	readonly grantToken?: string;
	readonly interactionId?: string;
	readonly expectedVersion?: number;
}

export type ProjectOutcome =
	| {
			readonly status: "ok";
			readonly opSeq: number;
			readonly replayed: boolean;
			readonly result: Record<string, unknown>;
	  }
	| {
			readonly status: "needs_owner";
			readonly opSeq: number;
			readonly replayed: boolean;
			readonly decisionId: string;
			readonly result: Record<string, unknown>;
	  }
	| ProjectRefusalReceipt;

export interface ScopedRead {
	readonly view: HomeReadView;
	readonly id?: string;
	readonly callerAudience: readonly string[];
	readonly cursor?: PageCursorBinding;
	readonly limit?: number;
	readonly maxBytes?: number;
	readonly query?: string;
	readonly subject?: string;
	readonly period?: string;
}

interface ProjectReadPage {
	readonly projectId: string;
	readonly homeEpoch: number;
	readonly headSeq: number;
	readonly page: ProjectedPage;
}

interface ProjectCursor {
	readonly fromSeq: number;
	readonly expectedEpoch?: number;
	readonly callerAudience: readonly string[];
}

interface ProjectFrame {
	readonly seq: number;
	readonly predecessorSeq: number;
	readonly homeEpoch: number;
	readonly op: string;
	readonly actorId: string;
	readonly requestId: string;
	readonly changes: readonly unknown[];
	readonly eventBytes: Uint8Array;
	readonly createdAt: number;
}

export interface ProjectHomeService {
	readonly connection: SqliteConnection;
	readonly apply: (request: ApplyRequest) => Effect.Effect<ProjectOutcome, HomeFailure>;
	readonly read: (request: ScopedRead) => Effect.Effect<ProjectReadPage, ReadFailure>;
	readonly observe: (cursor: ProjectCursor) => Stream.Stream<ProjectFrame, ReadFailure>;
}

type ProjectGrantKey = Uint8Array | CryptoKey;

interface SignProjectGrantOptions {
	readonly algorithm?: "ES256" | "HS256";
	readonly jwtAudience?: string;
	readonly nowMs?: number;
}

interface VerifyProjectGrantOptions {
	readonly algorithms?: readonly string[];
	readonly expectedIssuer?: string;
	readonly expectedAudience?: string;
	readonly nowMs?: number;
}

const VALID_GRANT_SEATS = new Set<ProjectGrantClaims["seat"]>([
	"dream",
	"ops",
	"mission",
	"owner",
	"chief",
	"manager",
	"staff",
	"errand",
	"system",
]);

function defaultGrantAudience(projectId: string): string {
	return `hudson:project:${projectId}`;
}

export async function signProjectGrantToken(
	claims: ProjectGrantClaims,
	signingKey: ProjectGrantKey,
	options: SignProjectGrantOptions = {},
): Promise<string> {
	const alg = options.algorithm ?? (signingKey instanceof Uint8Array ? "HS256" : "ES256");
	const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
	const expSec =
		claims.expiresAtMs !== undefined ? Math.floor(claims.expiresAtMs / 1000) : nowSec + 3600;
	const aud = options.jwtAudience ?? defaultGrantAudience(claims.projectId);
	return new SignJWT({
		projectId: claims.projectId,
		threadId: claims.threadId,
		hostId: claims.hostId,
		epoch: claims.homeEpoch,
		seat: claims.seat,
		...(claims.seatId !== undefined ? { seatId: claims.seatId } : {}),
		...(claims.generation !== undefined ? { generation: claims.generation } : {}),
		audience: claims.audience,
		allowedOps: claims.allowedOps,
		grant: claims,
	})
		.setProtectedHeader({ alg })
		.setIssuer(claims.issuer)
		.setSubject(claims.actorId)
		.setAudience(aud)
		.setIssuedAt(nowSec)
		.setExpirationTime(expSec)
		.sign(signingKey);
}

export async function verifyProjectGrantToken(
	token: string,
	verifyKey: ProjectGrantKey,
	options: VerifyProjectGrantOptions = {},
): Promise<ProjectGrantClaims> {
	const algorithms =
		options.algorithms !== undefined && options.algorithms.length > 0
			? options.algorithms.filter((a) => a.toLowerCase() !== "none")
			: verifyKey instanceof Uint8Array
				? ["HS256"]
				: ["ES256"];
	if (algorithms.length === 0) {
		throw new Error("No permitted JWT algorithms configured.");
	}
	const verified = await jwtVerify(token, verifyKey, {
		algorithms,
		...(options.expectedIssuer !== undefined ? { issuer: options.expectedIssuer } : {}),
		...(options.expectedAudience !== undefined ? { audience: options.expectedAudience } : {}),
		...(options.nowMs !== undefined ? { currentDate: new Date(options.nowMs) } : {}),
	});
	const payload = verified.payload as JWTPayload & {
		readonly grant?: ProjectGrantClaims;
		readonly projectId?: unknown;
		readonly threadId?: unknown;
		readonly hostId?: unknown;
		readonly epoch?: unknown;
		readonly generation?: unknown;
		readonly seat?: unknown;
	};
	const grant = payload.grant;
	if (!grant || typeof grant !== "object") {
		throw new Error("Missing grant payload in JWT.");
	}
	if (typeof payload.iss !== "string" || payload.iss.length === 0 || payload.iss !== grant.issuer) {
		throw new Error("JWT iss missing or mismatched with grant issuer.");
	}
	if (
		typeof payload.sub !== "string" ||
		payload.sub.length === 0 ||
		payload.sub !== grant.actorId
	) {
		throw new Error("JWT sub missing or mismatched with grant actorId.");
	}
	if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
		throw new Error("JWT exp claim is required.");
	}
	const audList =
		typeof payload.aud === "string"
			? [payload.aud]
			: Array.isArray(payload.aud)
				? payload.aud.filter((a): a is string => typeof a === "string" && a.length > 0)
				: [];
	if (audList.length === 0) {
		throw new Error("JWT aud claim is required.");
	}
	const expectedAud = options.expectedAudience ?? defaultGrantAudience(grant.projectId);
	if (!audList.includes(expectedAud)) {
		throw new Error("JWT aud does not match canonical target project audience.");
	}
	if (
		typeof grant.projectId !== "string" ||
		grant.projectId.length === 0 ||
		typeof grant.threadId !== "string" ||
		grant.threadId.length === 0 ||
		typeof grant.hostId !== "string" ||
		grant.hostId.length === 0 ||
		typeof grant.homeEpoch !== "number" ||
		!Number.isInteger(grant.homeEpoch) ||
		grant.homeEpoch < 1 ||
		!VALID_GRANT_SEATS.has(grant.seat) ||
		!Array.isArray(grant.audience) ||
		!Array.isArray(grant.allowedOps)
	) {
		throw new Error("JWT grant claims are malformed.");
	}
	if (
		(payload.projectId !== undefined && payload.projectId !== grant.projectId) ||
		(payload.threadId !== undefined && payload.threadId !== grant.threadId) ||
		(payload.hostId !== undefined && payload.hostId !== grant.hostId) ||
		(payload.epoch !== undefined && payload.epoch !== grant.homeEpoch) ||
		(payload.seat !== undefined && payload.seat !== grant.seat) ||
		(payload.generation !== undefined && payload.generation !== grant.generation)
	) {
		throw new Error("JWT top-level claims disagree with grant payload.");
	}
	return grant;
}

const CHIEF_EXCEPTION_OPS = new Set([
	"project_init",
	"project_pause",
	"project_resume",
	"project_archive",
	"project_delete",
	"project_recover",
	"decision_open",
	"decision_answer",
]);
const ERRAND_EXCEPTION_OPS = new Set(["decision_open"]);

function digestJson(value: unknown): string {
	return hexEncode(sha256(canonicalBytes(value)));
}

function readProjectMeta(tx: SqliteReadSyncTx):
	| {
			readonly id: string;
			readonly account_id: string;
			readonly name: string;
			readonly goal: string;
			readonly status: string;
			readonly home_host_id: string;
			readonly home_epoch: number;
			readonly op_seq: number;
			readonly version: number;
			readonly deleted_at: number | null;
			readonly recovery_until: number | null;
	  }
	| undefined {
	return tx.get(
		"SELECT id, account_id, name, goal, status, home_host_id, home_epoch, op_seq, version, deleted_at, recovery_until FROM project_meta LIMIT 1",
	);
}

function checkGrantAdmission(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	op: string,
	nowMs: number,
	expectedIssuer?: string,
	args?: Record<string, unknown>,
): void {
	if (
		!grant.issuer ||
		!grant.actorId ||
		!grant.threadId ||
		!grant.projectId ||
		!grant.hostId ||
		!Number.isInteger(grant.homeEpoch) ||
		grant.homeEpoch < 1
	) {
		throw new RefusalSignal("invalid_grant", { detail: "Grant is missing mandatory claims." });
	}
	if (expectedIssuer !== undefined && grant.issuer !== expectedIssuer) {
		throw new RefusalSignal("invalid_grant", { detail: "Grant issuer mismatch." });
	}
	if (grant.expiresAtMs !== undefined && nowMs > grant.expiresAtMs) {
		throw new RefusalSignal("stale_grant", { detail: "Grant has expired." });
	}
	const meta = readProjectMeta(tx);
	if (meta && op !== "project_init") {
		if (grant.projectId !== meta.id) {
			throw new RefusalSignal("out_of_scope", {
				detail: `Grant targets project ${grant.projectId}, home owns ${meta.id}.`,
			});
		}
		if (meta.status === "migrating" || meta.status === "moved" || meta.status === "released") {
			throw new RefusalSignal("wrong_home", {
				detail: `Project home is ${meta.status} and no longer accepts mutations.`,
				current: {
					homeHostId: meta.home_host_id,
					homeEpoch: meta.home_epoch,
					status: meta.status,
				},
			});
		}
		if (grant.hostId !== meta.home_host_id || grant.homeEpoch !== meta.home_epoch) {
			throw new RefusalSignal("wrong_home", {
				current: { homeHostId: meta.home_host_id, homeEpoch: meta.home_epoch },
			});
		}
	}
	if (grant.seatId !== undefined) {
		const seat = tx.get<{
			readonly generation: number;
			readonly state: string;
			readonly thread_id: string | null;
		}>("SELECT generation, state, thread_id FROM staff_seats WHERE id = ?", grant.seatId);
		if (seat) {
			if (grant.generation !== undefined && seat.generation !== grant.generation) {
				throw new RefusalSignal("stale_grant", {
					detail: `Grant generation ${grant.generation} superseded by ${seat.generation}.`,
					current: { seatId: grant.seatId, generation: seat.generation },
				});
			}
			if (seat.thread_id !== null && seat.thread_id !== grant.threadId) {
				throw new RefusalSignal("invalid_grant", {
					detail: `Grant thread '${grant.threadId}' does not match seat '${grant.seatId}' thread '${seat.thread_id}'.`,
				});
			}
		}
	}
	// invariant(AD-26/Auth): never treat seat 'owner' as an implicit wildcard; allowedOps must explicitly authorize the operation, and staff handover exception is strictly scoped to own seat.
	const wildcard = grant.allowedOps.includes("*");
	const explicitlyAllowed = grant.allowedOps.includes(op);
	const isOwnHandoverException =
		grant.seat === "staff" &&
		op === "staff_transition" &&
		grant.allowedOps.includes("handover") &&
		grant.seatId !== undefined &&
		typeof args?.seatId === "string" &&
		args.seatId === grant.seatId &&
		(args.toState === "replacing" ||
			(args.toState === "active" &&
				typeof args.handoverId === "string" &&
				args.handoverId.length > 0));
	const exceptionAllowed =
		(grant.seat === "chief" && CHIEF_EXCEPTION_OPS.has(op)) ||
		(grant.seat === "errand" && ERRAND_EXCEPTION_OPS.has(op)) ||
		isOwnHandoverException;

	if (!wildcard && !explicitlyAllowed && !exceptionAllowed) {
		throw new RefusalSignal("invalid_grant", {
			detail: `Grant for seat '${grant.seat}' does not permit operation '${op}'.`,
		});
	}
}

export function answerDecisionRequestSync(tx: SqliteSyncTx, request: ApplyRequest, nowMs: number) {
	const { args: a, grant } = request;
	resolveDecisionAuthority(tx, request, nowMs);
	const dec = answerDecisionSync(tx, {
		decisionId: String(a.decisionId ?? ""),
		expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
		option: String(a.option ?? ""),
		actorId: grant.actorId,
		actorSeat:
			grant.seat === "owner" || grant.seat === "chief" || grant.seat === "manager"
				? grant.seat
				: "staff",
		chiefAuthorized:
			grant.seat === "chief" &&
			(grant.allowedOps.includes("decision_answer") || grant.allowedOps.includes("*")),
		...(typeof a.note === "string" ? { note: a.note } : {}),
		nowMs,
	});
	applyEscalationAnswer(tx, request, nowMs);
	return {
		decisionId: dec.id,
		state: dec.state,
		answeredOption: dec.answered_option,
		...(grant.ownerObjective && a.displayedDigest
			? {
					submission: grant.ownerObjective.submission,
					decision: {
						id: String(a.decisionId),
						version: Number(a.expectedVersion),
						digest: String(a.displayedDigest),
					},
				}
			: {}),
		version: dec.version,
	};
}

export const settleMemoryWrite = (conn: SqliteConnection, request: ApplyRequest) =>
	Effect.gen(function* () {
		if (request.op !== "memory_write") return undefined;
		if (request.args.action !== "forget") {
			yield* refreshMemoryMirrors(conn, yield* Clock.currentTimeMillis);
			return undefined;
		}

		const unresolvedMirrors = yield* finishMemoryForget(conn, request.grant.projectId);
		return unresolvedMirrors.length
			? { disposition: "mirror_redaction_pending", unresolvedMirrors }
			: undefined;
	});

type ProjectMetaRow = NonNullable<ReturnType<typeof readProjectMeta>>;

function applyProjectLifecycleOpSync(
	tx: SqliteSyncTx,
	request: ApplyRequest,
	meta: ProjectMetaRow,
	targetStatus: "paused" | "active" | "archived" | "deleted",
	opSeq: number,
	nowMs: number,
) {
	if (request.grant.seat !== "owner" && request.grant.seat !== "chief") {
		throw new RefusalSignal("wrong_seat");
	}
	if (request.expectedVersion !== undefined && meta.version !== request.expectedVersion) {
		throw new RefusalSignal("stale_version", {
			current: { projectId: meta.id, version: meta.version, status: meta.status },
		});
	}
	if (request.op === "project_recover") {
		if (meta.status !== "deleted") throw new RefusalSignal("invalid_transition");
		if (meta.recovery_until !== null && nowMs > meta.recovery_until) {
			throw new RefusalSignal("project_deleted", {
				detail: "Recovery window expired.",
			});
		}
	}
	const deletedAt = targetStatus === "deleted" ? nowMs : null;
	const recoveryUntil = targetStatus === "deleted" ? nowMs + 30 * 86_400_000 : null;
	tx.run(
		"UPDATE project_meta SET status = ?, op_seq = ?, version = version + 1, deleted_at = ?, recovery_until = ?, updated_at = ? WHERE id = ?",
		targetStatus,
		opSeq,
		deletedAt,
		recoveryUntil,
		nowMs,
		meta.id,
	);
	enqueueProjectEffectSync(tx, {
		target: "account/directory",
		kind: "registry_update",
		requestId: request.requestId,
		slot: request.op,
		payload: { projectId: meta.id, status: targetStatus, sourceSeq: opSeq },
		opSeq,
		nowMs,
	});
	return {
		outcomeKind: "ok" as const,
		result: { projectId: meta.id, status: targetStatus, version: meta.version + 1 },
		changes: [{ t: "project", id: meta.id, status: targetStatus }],
		audience: ["*"] as const,
	};
}

function executeCatalogueOpSync(
	tx: SqliteSyncTx,
	request: ApplyRequest,
	opSeq: number,
	nowMs: number,
): {
	readonly outcomeKind: "ok" | "needs_owner";
	readonly decisionId?: string;
	readonly result: Record<string, unknown>;
	readonly changes: readonly unknown[];
	readonly audience: readonly string[];
	readonly closedInteraction?: boolean;
	readonly noOp?: boolean;
} {
	const a = request.args;
	const meta = readProjectMeta(tx);

	if (request.op === "project_init") {
		if (meta) {
			throw new RefusalSignal("setup_applied", {
				detail: `Project home is already initialized for '${meta.id}'.`,
				current: {
					projectId: meta.id,
					status: meta.status,
					homeEpoch: meta.home_epoch,
					opSeq: meta.op_seq,
				},
			});
		}
		if (a.projectId !== undefined && String(a.projectId) !== request.grant.projectId) {
			throw new RefusalSignal("out_of_scope", {
				detail: `project_init projectId '${String(a.projectId)}' disagrees with grant projectId '${request.grant.projectId}'.`,
			});
		}
		if (a.homeHostId !== undefined && String(a.homeHostId) !== request.grant.hostId) {
			throw new RefusalSignal("out_of_scope", {
				detail: `project_init homeHostId '${String(a.homeHostId)}' disagrees with grant hostId '${request.grant.hostId}'.`,
			});
		}
		if (a.hostId !== undefined && String(a.hostId) !== request.grant.hostId) {
			throw new RefusalSignal("out_of_scope", {
				detail: `project_init hostId '${String(a.hostId)}' disagrees with grant hostId '${request.grant.hostId}'.`,
			});
		}
		const projectId = request.grant.projectId;
		const accountId = String(a.accountId ?? "acct_default");
		const name = String(a.name ?? "").trim();
		const rawGoal = typeof a.goal === "string" ? a.goal.trim() : "";
		const goal = rawGoal.length > 0 ? rawGoal : name ? `Deliver ${name}` : "";
		if (!name || !goal) {
			throw new RefusalSignal("goal_required");
		}
		const hostId = request.grant.hostId;
		const settings = a.settings ?? {};
		tx.run(
			`INSERT INTO project_meta(
				id, account_id, name, goal, status, home_host_id, home_epoch,
				op_seq, version, settings_json, charter_json, created_at, updated_at
			) VALUES(?, ?, ?, ?, 'active', ?, 1, ?, 1, ?, NULL, ?, ?)`,
			projectId,
			accountId,
			name,
			goal,
			hostId,
			opSeq,
			canonicalJson(settings),
			nowMs,
			nowMs,
		);
		enqueueProjectEffectSync(tx, {
			target: "account/directory",
			kind: "registry_update",
			requestId: request.requestId,
			slot: "init",
			payload: { projectId, homeHostId: hostId, homeEpoch: 1, sourceSeq: opSeq },
			opSeq,
			nowMs,
		});
		return {
			outcomeKind: "ok",
			result: { projectId, name, goal, homeEpoch: 1, opSeq },
			changes: [{ t: "project", id: projectId, op: "init" }],
			audience: ["*"],
		};
	}

	if (request.op === "project_recover") {
		if (!meta) throw new RefusalSignal("unknown_project");
		return applyProjectLifecycleOpSync(tx, request, meta, "active", opSeq, nowMs);
	}

	if (!meta) {
		throw new RefusalSignal("unknown_project", {
			detail: "Project home has not been initialized.",
		});
	}
	if (meta.status === "deleted" || meta.deleted_at !== null) {
		throw new RefusalSignal("project_deleted", {
			current: { projectId: meta.id, status: meta.status },
		});
	}

	if (MISSION_OPERATIONS.has(request.op)) return applyMissionCommand(tx, request, nowMs);
	if (
		request.grant.seat === "mission" &&
		["work_create", "work_assign", "work_close", "work_review_assign"].includes(request.op)
	) {
		const grant = request.grant;
		admitPrincipal(tx, grant, request.op);
		const mission = tx.get<{ id: string }>(
			"SELECT id FROM missions WHERE mission_thread_id=? AND generation=? AND current=1 AND state IN ('reserved','running','waiting')",
			grant.threadId,
			grant.generation ?? 0,
		);
		if (!mission) throw new RefusalSignal("stale_grant");
		const work = String(a.workItemId);
		if (request.op === "work_create")
			tx.run(
				"INSERT INTO mission_work_items VALUES(?,?,?)",
				work,
				mission.id,
				grant.generation ?? 0,
			);
		else if (
			!tx.get(
				"SELECT 1 FROM mission_work_items WHERE work=? AND mission=? AND generation=?",
				work,
				mission.id,
				grant.generation ?? 0,
			)
		)
			throw new RefusalSignal("out_of_scope");
		if (request.op === "work_assign" || request.op === "work_review_assign") {
			const role = request.op === "work_assign" ? "author" : "reviewer";
			if (
				!tx.get(
					"SELECT 1 FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN staff_seats s ON s.id=json_extract(bm.contract_json,'$.standingSeat.id') AND s.generation=json_extract(bm.contract_json,'$.standingSeat.generation') WHERE b.mission_id=? AND b.generation=? AND bm.terminal_state IS NULL AND bm.child_thread_id=s.thread_id AND s.state='active' AND s.id=? AND (?='reviewer' OR bm.child_run_id=?)",
					mission.id,
					grant.generation ?? 0,
					String(role === "author" ? a.seatId : a.reviewerSeatId),
					role,
					String(a.runId ?? ""),
				)
			)
				throw new RefusalSignal("out_of_scope");
		}
	}
	switch (request.op) {
		case "memory_write": {
			const result = executiveMemoryWrite(tx, request, nowMs);
			tx.run("UPDATE project_meta SET op_seq=?,updated_at=? WHERE id=?", opSeq, nowMs, meta.id);
			return {
				outcomeKind: "ok",
				result,
				changes: [{ op: "memory_changed" }],
				audience: ["owner"],
			};
		}
		case "executive_principal_set":
		case "executive_principal_revoke": {
			const result = principalCommand(tx, request, nowMs);
			tx.run("UPDATE project_meta SET op_seq=?,updated_at=? WHERE id=?", opSeq, nowMs, meta.id);
			return {
				outcomeKind: "ok",
				result,
				changes: [{ op: request.op, seatId: result.seatId }],
				audience: ["owner"],
			};
		}

		case "project_pause":
		case "project_resume":
		case "project_archive":
		case "project_delete": {
			const targetStatus =
				request.op === "project_pause"
					? "paused"
					: request.op === "project_resume"
						? "active"
						: request.op === "project_archive"
							? "archived"
							: "deleted";
			return applyProjectLifecycleOpSync(tx, request, meta, targetStatus, opSeq, nowMs);
		}

		case "project_update_charter": {
			if (
				request.grant.seat !== "owner" &&
				request.grant.seat !== "chief" &&
				request.grant.seat !== "manager"
			) {
				throw new RefusalSignal("wrong_seat", {
					detail: `Seat '${request.grant.seat}' is not authorized to update project charter.`,
				});
			}
			const text = String(a.text ?? "");
			const docId = String(a.documentId ?? "doc_charter");
			const revision = meta.version + 1;
			const repin = buildCharterRepinNotice(text, revision, docId);
			tx.run(
				"UPDATE project_meta SET charter_json = ?, op_seq = ?, version = ?, updated_at = ? WHERE id = ?",
				canonicalJson({ text, revision, digest: repin.charterDigest, mode: repin.mode }),
				opSeq,
				revision,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { revision, mode: repin.mode, digest: repin.charterDigest, notice: repin.notice },
				changes: [{ t: "charter", revision }],
				audience: ["*"],
			};
		}

		case "staff_propose": {
			if (
				request.grant.seat !== "owner" &&
				request.grant.seat !== "chief" &&
				request.grant.seat !== "manager"
			) {
				throw new RefusalSignal("wrong_seat", {
					detail: `Seat '${request.grant.seat}' is not authorized to propose staff seats.`,
				});
			}
			const seat = proposeSeatSync(tx, {
				audience: request.grant.audience,
				seatId: String(a.seatId ?? ""),
				roleId: String(a.roleId ?? ""),
				...(typeof a.title === "string" ? { title: a.title } : {}),
				...(typeof a.summary === "string" ? { summary: a.summary } : {}),
				...(typeof a.outcome === "string" ? { outcome: a.outcome } : {}),
				...(Array.isArray(a.areas) ? { areas: a.areas.map(String) } : {}),
				...(typeof a.maxSeats === "number" ? { maxSeats: a.maxSeats } : {}),
				...(typeof a.hostId === "string" ? { hostId: a.hostId } : {}),
				nowMs,
			});
			if (a.needsOwnerApproval === true) {
				const decId = String(a.decisionId ?? `dec_hire_${seat.id}`);
				openOrFoldDecisionSync(tx, {
					scope: request.grant.projectId,
					id: decId,
					foldKey: `hire:${seat.id}`,
					askerId: request.grant.actorId,
					authority: "owner",
					question: `Approve hiring ${seat.title} (${seat.role_id})?`,
					options: ["approve", "reject"],
					recommendation: "approve",
					nowMs,
				});
				tx.run(
					"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
					opSeq,
					nowMs,
					meta.id,
				);
				return {
					outcomeKind: "needs_owner",
					decisionId: decId,
					result: { seatId: seat.id, state: seat.state, decisionId: decId },
					changes: [{ t: "staff", id: seat.id, state: seat.state }],
					audience: ["owner", "manager"],
				};
			}
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { seatId: seat.id, state: seat.state, version: seat.version },
				changes: [{ t: "staff", id: seat.id, state: seat.state }],
				audience: ["*"],
			};
		}

		case "staff_transition": {
			if (
				request.grant.seat === "mission" ||
				request.grant.seat === "ops" ||
				request.grant.seat === "dream"
			)
				throw new RefusalSignal("wrong_seat");
			const seat = transitionSeatSync(tx, {
				seatId: String(a.seatId ?? ""),
				expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
				toState: String(a.toState ?? "") as StaffSeatState,
				actorId: request.grant.actorId,
				actorSeat: request.grant.seat,
				...(request.grant.seatId !== undefined ? { actorSeatId: request.grant.seatId } : {}),
				...(typeof a.threadId === "string" ? { threadId: a.threadId } : {}),
				...(typeof a.hostId === "string" ? { hostId: a.hostId } : {}),
				...(typeof a.handoverId === "string" ? { handoverId: a.handoverId } : {}),
				...(typeof a.handoverArtifactRef === "string"
					? { handoverArtifactRef: a.handoverArtifactRef }
					: {}),
				...(a.cancelReplacement === true ? { cancelReplacement: true } : {}),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: {
					seatId: seat.id,
					state: seat.state,
					generation: seat.generation,
					version: seat.version,
				},
				changes: [{ t: "staff", id: seat.id, state: seat.state, generation: seat.generation }],
				audience: ["*"],
			};
		}

		case "staff_offline_miss": {
			const outcome = recordSeatOfflineMissSync(tx, String(a.seatId ?? ""), nowMs);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { ...outcome },
				changes: [{ t: "staff", id: outcome.seatId, misses: outcome.misses }],
				audience: ["manager", "owner"],
			};
		}

		case "work_create": {
			const reviewPolicy = parseWorkReviewPolicy(a.reviewPolicy);
			const item = createWorkItemSync(tx, {
				id: String(a.workItemId ?? ""),
				title: String(a.title ?? ""),
				brief: String(a.brief ?? ""),
				...(typeof a.tier === "number" ? { tier: a.tier } : {}),
				...(typeof a.priority === "number" ? { priority: a.priority } : {}),
				...(typeof a.backlogOrder === "number" ? { backlogOrder: a.backlogOrder } : {}),
				...(Array.isArray(a.dependsOn) ? { dependsOn: a.dependsOn.map(String) } : {}),
				nowMs,
			});
			if (reviewPolicy !== "independent") {
				setWorkReviewPolicySync(tx, item.id, reviewPolicy);
			}
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { workItemId: item.id, status: item.status, version: item.version, reviewPolicy },
				changes: [{ t: "work", id: item.id, status: item.status }],
				audience: ["*"],
			};
		}

		case "work_assign": {
			if (!["manager", "owner", "mission"].includes(request.grant.seat))
				throw new RefusalSignal("wrong_seat");
			const item = assignWorkItemSync(tx, {
				workItemId: String(a.workItemId ?? ""),
				expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
				seatId: String(a.seatId ?? ""),
				runId: String(a.runId ?? ""),
				hostId: String(a.hostId ?? request.grant.hostId),
				nowMs,
			});
			enqueueProjectEffectSync(tx, {
				target: item.host_id ?? request.grant.hostId,
				kind: "deliver",
				requestId: request.requestId,
				slot: `work_assign:${item.id}`,
				payload: {
					kind: "work_assign",
					workItemId: item.id,
					seatId: item.assignee_seat_id,
					revision: item.revision,
				},
				opSeq,
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: {
					workItemId: item.id,
					assigneeSeatId: item.assignee_seat_id,
					revision: item.revision,
					version: item.version,
				},
				changes: [{ t: "work", id: item.id, status: item.status }],
				audience: ["*"],
			};
		}

		case "work_usage": {
			recordWorkUsageSync(tx, {
				id: String(a.usageId ?? `${request.requestId}:usage`),
				workItemId: String(a.workItemId ?? ""),
				actorId: request.grant.actorId,
				hostId: request.grant.hostId,
				workRevision: Number(a.workRevision ?? 1),
				runId: String(a.runId ?? ""),
				tokensIn: Number(a.tokensIn ?? 0),
				tokensOut: Number(a.tokensOut ?? 0),
				currency: String(a.currency ?? "USD"),
				spendMinor: Number(a.spendMinor ?? 0),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { recorded: true },
				changes: [{ t: "work_usage", workItemId: String(a.workItemId ?? "") }],
				audience: ["manager", "owner"],
			};
		}

		case "work_review_assign": {
			if (!["manager", "owner", "mission"].includes(request.grant.seat))
				throw new RefusalSignal("wrong_seat");
			const item = getWorkItemOrThrow(tx, String(a.workItemId));
			assignWorkReview(tx, item, a, request.requestId);
			tx.run("UPDATE project_meta SET op_seq=?,updated_at=? WHERE id=?", opSeq, nowMs, meta.id);
			return {
				outcomeKind: "ok",
				result: { assignmentId: request.requestId },
				changes: [{ t: "work_review_assign", id: item.id }],
				audience: request.grant.audience,
			};
		}
		case "work_review": {
			const item = getWorkItemOrThrow(tx, String(a.workItemId));
			const seat = checkWorkSeat(tx, request.grant);
			const assignment = reviewAssignments(tx, item).find(({ id }) => id === a.assignmentId);
			const binding = request.grant.workBinding;
			if (
				binding?.reviewerMissionGeneration !== undefined &&
				(!request.grant.actorPlacement ||
					!runnerReviewAssignment(
						tx,
						String(a.assignmentId),
						request.grant.threadId,
						request.grant.actorPlacement.hostId,
						request.grant.actorPlacement.epoch,
						binding.reviewerMissionGeneration,
					))
			)
				throw new RefusalSignal("invalid_review");
			if (
				request.grant.workBinding?.itemId !== item.id ||
				request.grant.workBinding.revision !== item.revision ||
				request.grant.workBinding.runId !== item.run_id ||
				request.grant.workBinding.reviewAssignment !== assignment?.id ||
				item.status !== "in_progress" ||
				!assignment ||
				a.assignmentId !== assignment.id ||
				(a.evidenceId !== undefined && a.evidenceId !== assignment.evidence_id) ||
				a.digest !== assignment.artifact_digest ||
				a.workRevision !== item.revision ||
				assignment.reviewer_seat_id !== seat ||
				(a.reviewerSeatId !== undefined && a.reviewerSeatId !== seat)
			)
				throw new RefusalSignal("invalid_review");
			const verdict = Schema.decodeUnknownOption(ReviewVerdict)(a);
			if (verdict._tag === "None") throw new RefusalSignal("invalid_review");
			recordIndependentReviewSync(tx, {
				...verdict.value,
				reviewId: String(a.reviewId ?? request.requestId),
				workItemId: item.id,
				workRevision: item.revision,
				reviewerSeatId: seat,
				assignmentId: assignment.id,
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { reviewId: String(a.reviewId ?? request.requestId) },
				changes: [{ t: "work_review", id: String(a.reviewId ?? request.requestId) }],
				audience: ["*"],
			};
		}

		case "work_review_dispute": {
			recordReviewDisputeSync(tx, {
				reviewId: String(a.reviewId ?? ""),
				expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
				findingId: String(a.findingId ?? ""),
				raisedBy: request.grant.actorId,
				rationale: String(a.rationale ?? ""),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { disputed: true },
				changes: [{ t: "work_review_dispute", id: String(a.reviewId ?? "") }],
				audience: ["*"],
			};
		}

		case "work_evidence": {
			const item = getWorkItemOrThrow(tx, String(a.workItemId ?? ""));
			const evidenceId = String(a.evidenceId ?? `${request.requestId}:ev`);
			const workRevision = Number(a.workRevision ?? item.revision);
			if (workRevision !== item.revision) {
				throw new RefusalSignal("stale_evidence", {
					current: { workItemId: item.id, revision: item.revision },
				});
			}
			const producer = checkWorkSeat(tx, request.grant);
			const binding = request.grant.workBinding;
			if (
				binding?.authorMissionGeneration !== undefined &&
				(!request.grant.actorPlacement ||
					!runnerEvidenceAssignment(
						tx,
						item.id,
						request.grant.threadId,
						request.grant.actorPlacement.hostId,
						request.grant.actorPlacement.epoch,
						binding.authorMissionGeneration,
					))
			)
				throw new RefusalSignal("stale_grant");
			if (
				request.grant.workBinding?.itemId !== item.id ||
				request.grant.workBinding.revision !== item.revision ||
				request.grant.workBinding.runId !== item.run_id ||
				item.status !== "in_progress" ||
				item.assignee_seat_id !== producer ||
				item.run_id !== a.runId ||
				!item.run_id
			)
				throw new RefusalSignal("run_identity_mismatch");
			const size = verifyEvidenceBytes(a.artifactBytes, a.digest);
			const audience = request.grant.audience;
			tx.run(
				`INSERT INTO work_evidence(
					id, work_item_id, work_revision, producer_thread_id, producer_entry_id,
					producer_role, verified, audience_json, description, locator,
					media_type, digest, size_bytes, created_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				evidenceId,
				item.id,
				workRevision,
				request.grant.threadId,
				String(a.producerEntryId ?? request.requestId),
				request.grant.seat,
				1,
				canonicalJson(audience),
				String(a.description ?? ""),
				String(a.locator ?? ""),
				typeof a.mediaType === "string" ? a.mediaType : null,
				typeof a.digest === "string" ? a.digest : null,
				size,
				nowMs,
			);
			tx.run("INSERT INTO work_artifact_contents VALUES(?,?)", evidenceId, String(a.artifactBytes));
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { evidenceId, workItemId: item.id, workRevision },
				changes: [{ t: "work_evidence", id: evidenceId, workItemId: item.id }],
				audience,
			};
		}

		case "work_close": {
			const item = getWorkItemOrThrow(tx, String(a.workItemId ?? ""));
			const expectedVersion = Number(a.expectedVersion ?? request.expectedVersion ?? item.version);
			if (item.version !== expectedVersion) {
				throw new RefusalSignal("stale_version", {
					current: { workItemId: item.id, version: item.version },
				});
			}
			if (!["manager", "owner", "mission"].includes(request.grant.seat)) {
				throw new RefusalSignal("wrong_seat");
			}
			if (item.status === "closed" || item.status === "accepted") {
				throw new RefusalSignal("closed_work_item", {
					current: { workItemId: item.id, status: item.status },
				});
			}
			if (item.assignee_seat_id === null) {
				throw new RefusalSignal("unassigned_work", {
					detail: "Work item must be assigned to a seat before closure.",
					current: { workItemId: item.id, status: item.status },
				});
			}
			const evidenceRow = tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM work_evidence WHERE work_item_id = ? AND work_revision = ?",
				item.id,
				item.revision,
			);
			if ((evidenceRow?.cnt ?? 0) === 0) {
				throw new RefusalSignal("missing_evidence", {
					detail: `Work item '${item.id}' revision ${item.revision} requires evidence before closure.`,
					current: { workItemId: item.id, revision: item.revision },
				});
			}
			const reviewPolicy = assertWorkCloseReviewPolicySync(tx, item);
			tx.run(
				"UPDATE work_items SET status = 'closed', manager_closed_revision = revision, version = version + 1, updated_at = ? WHERE id = ?",
				nowMs,
				item.id,
			);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: {
					workItemId: item.id,
					closedRevision: item.revision,
					version: item.version + 1,
					reviewPolicy,
				},
				changes: [{ t: "work", id: item.id, status: "closed" }],
				audience: ["*"],
			};
		}

		case "work_owner_accept": {
			if (request.grant.seat !== "owner") {
				throw new RefusalSignal("wrong_seat", { detail: "Only owner can accept delivered work." });
			}
			const item = getWorkItemOrThrow(tx, String(a.workItemId ?? ""));
			const shownRevision = Number(a.shownRevision ?? 0);
			const expectedVersion = Number(a.expectedVersion ?? request.expectedVersion ?? 0);
			if (item.owner_accepted_revision === shownRevision && item.status === "accepted") {
				return {
					outcomeKind: "ok",
					result: { workItemId: item.id, state: "already_accepted", revision: shownRevision },
					changes: [],
					audience: ["owner", "manager"],
					noOp: true,
				};
			}
			if (item.manager_closed_revision === null) {
				throw new RefusalSignal("work_not_delivered", {
					detail: "Work item is awaiting Manager closure before owner acceptance.",
					current: { workItemId: item.id, status: item.status, state: "awaiting_closure" },
				});
			}
			if (item.manager_closed_revision !== shownRevision || item.revision !== shownRevision) {
				throw new RefusalSignal("stale_acceptance", {
					detail: "Shown revision does not match Manager-closed current revision.",
					current: {
						workItemId: item.id,
						currentRevision: item.revision,
						managerClosedRevision: item.manager_closed_revision,
					},
				});
			}
			if (item.version !== expectedVersion) {
				throw new RefusalSignal("stale_version", {
					current: { workItemId: item.id, version: item.version },
				});
			}
			tx.run(
				"UPDATE work_items SET status = 'accepted', owner_accepted_revision = ?, version = version + 1, updated_at = ? WHERE id = ?",
				shownRevision,
				nowMs,
				item.id,
			);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: {
					workItemId: item.id,
					state: "accepted",
					revision: shownRevision,
					version: item.version + 1,
				},
				changes: [{ t: "work", id: item.id, status: "accepted" }],
				audience: ["*"],
				closedInteraction: true,
			};
		}

		case "decision_propose":
		case "decision_open": {
			if (request.op === "decision_propose") admitPrincipal(tx, request.grant, request.op);
			const res = openDecisionSync(
				tx,
				request,
				nowMs,
				a.authority === "manager" ? "manager" : "owner",
			);
			const owned = res.decision.authority === "owner" && res.decision.state === "open";
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: owned ? "needs_owner" : "ok",
				...(owned ? { decisionId: res.decision.id } : {}),
				result: proposalReceipt(res),
				changes: [{ t: "decision", id: res.decision.id, folded: res.folded }],
				audience: ["*"],
			};
		}

		case "decision_answer": {
			const result = answerDecisionRequestSync(tx, request, nowMs);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result,
				changes: [{ t: "decision", id: result.decisionId, state: result.state }],
				audience: ["*"],
				closedInteraction: true,
			};
		}

		case "decision_default": {
			const dec = applyReversibleDefaultSync(tx, String(a.decisionId ?? ""), nowMs);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { decisionId: dec.id, state: dec.state, answeredOption: dec.answered_option },
				changes: [{ t: "decision", id: dec.id, state: dec.state }],
				audience: ["*"],
				closedInteraction: true,
			};
		}

		case "decision_withdraw": {
			const dec = withdrawDecisionSync(
				tx,
				String(a.decisionId ?? ""),
				request.grant.actorId,
				nowMs,
			);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { decisionId: dec.id, state: dec.state },
				changes: [{ t: "decision", id: dec.id, state: dec.state }],
				audience: ["*"],
				closedInteraction: true,
			};
		}

		case "consultation_open": {
			const dec = openConsultationRoundSync(tx, {
				decisionId: String(a.decisionId ?? ""),
				expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
				participants: Array.isArray(a.participants) ? a.participants.map(String) : [],
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { decisionId: dec.id, round: dec.consultation_round, version: dec.version },
				changes: [{ t: "consultation", id: dec.id, round: dec.consultation_round }],
				audience: ["*"],
			};
		}

		case "consultation_post": {
			postConsultationPositionSync(tx, {
				decisionId: String(a.decisionId ?? ""),
				round: Number(a.round ?? 0),
				seatId: String(a.seatId ?? request.grant.seatId ?? request.grant.actorId),
				position: String(a.position ?? ""),
				rationale: String(a.rationale ?? ""),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { posted: true },
				changes: [{ t: "consultation_post", decisionId: String(a.decisionId ?? "") }],
				audience: ["*"],
			};
		}

		case "consultation_close": {
			const dec = closeConsultationRoundSync(tx, {
				decisionId: String(a.decisionId ?? ""),
				expectedVersion: Number(a.expectedVersion ?? request.expectedVersion ?? 0),
				force: a.force === true,
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: {
					decisionId: dec.id,
					consultationState: dec.consultation_state,
					version: dec.version,
				},
				changes: [{ t: "consultation_close", id: dec.id }],
				audience: ["*"],
			};
		}

		case "duty_register": {
			const duty = registerDutySync(tx, {
				id: String(a.dutyId ?? ""),
				seatId: String(a.seatId ?? ""),
				what: String(a.what ?? ""),
				timezone: String(a.timezone ?? "UTC"),
				workingDaysAfterPeriod: Number(a.workingDaysAfterPeriod ?? 5),
				evidenceKind: String(a.evidenceKind ?? "artifact"),
				evidencePrefix: String(a.evidencePrefix ?? ""),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { dutyId: duty.id },
				changes: [{ t: "duty", id: duty.id }],
				audience: ["*"],
			};
		}

		case "duty_open_run": {
			const run = openDutyRunSync(tx, {
				runId: String(a.runId ?? ""),
				dutyId: String(a.dutyId ?? ""),
				periodId: String(a.periodId ?? ""),
				periodEndMs: Number(a.periodEndMs ?? nowMs),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { runId: run.id, deadlineAt: run.deadline_at, rung: run.rung },
				changes: [{ t: "duty_run", id: run.id }],
				audience: ["*"],
			};
		}

		case "duty_defer": {
			const run = deferDutyRunSync(tx, String(a.runId ?? ""), nowMs);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { runId: run.id, deferredUntil: run.deferred_until },
				changes: [{ t: "duty_run", id: run.id }],
				audience: ["*"],
			};
		}

		case "duty_advance": {
			const outcome = advanceDutyRungSync(tx, String(a.runId ?? ""), nowMs);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { runId: outcome.run.id, rung: outcome.run.rung, action: outcome.action },
				changes: [{ t: "duty_run", id: outcome.run.id, rung: outcome.run.rung }],
				audience: ["*"],
			};
		}

		case "duty_complete": {
			const run = completeDutyRunSync(tx, {
				runId: String(a.runId ?? ""),
				evidenceId: String(a.evidenceId ?? ""),
				evidenceKind: String(a.evidenceKind ?? ""),
				evidenceTitle: String(a.evidenceTitle ?? ""),
				evidenceProducedAt: Number(a.evidenceProducedAt ?? nowMs),
				periodStartMs: Number(a.periodStartMs ?? 0),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { runId: run.id, state: run.state, evidenceId: run.evidence_id },
				changes: [{ t: "duty_run", id: run.id, state: run.state }],
				audience: ["*"],
			};
		}

		case "board_thread_create": {
			const id = String(a.threadId ?? "");
			const audience = Array.isArray(a.audience) ? a.audience.map(String) : ["*"];
			createBoardThreadSync(tx, {
				id,
				title: String(a.title ?? ""),
				authorId: request.grant.actorId,
				audience,
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { threadId: id },
				changes: [{ t: "board_thread", id }],
				audience,
			};
		}

		case "board_post": {
			const id = String(a.postId ?? "");
			const threadId = String(a.threadId ?? "");
			const threadRow = tx.get<{ readonly audience_json: string }>(
				"SELECT audience_json FROM board_threads WHERE id = ?",
				threadId,
			);
			if (!threadRow) {
				throw new RefusalSignal("unknown_board_thread", {
					detail: `Board thread ${threadId} does not exist.`,
				});
			}
			const threadAudience = JSON.parse(threadRow.audience_json) as readonly string[];
			if (!isAudienceVisible(threadAudience, request.grant.audience)) {
				throw new RefusalSignal("out_of_scope", {
					detail: `Caller is not in audience for board thread '${threadId}'.`,
				});
			}
			const requestedAudience = Array.isArray(a.audience) ? a.audience.map(String) : undefined;
			const effectiveAudience = postToBoardSync(tx, {
				id,
				threadId,
				authorId: request.grant.actorId,
				body: String(a.body ?? ""),
				attribution: { actorId: request.grant.actorId, seat: request.grant.seat },
				...(requestedAudience !== undefined ? { audience: requestedAudience } : {}),
				nowMs,
			});
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { postId: id, audience: effectiveAudience },
				changes: [{ t: "board_post", id }],
				audience: effectiveAudience,
			};
		}

		case "board_subscribe": {
			subscribeBoardThreadSync(
				tx,
				String(a.threadId ?? ""),
				String(a.seatId ?? request.grant.seatId ?? request.grant.actorId),
				nowMs,
			);
			tx.run(
				"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE id = ?",
				opSeq,
				nowMs,
				meta.id,
			);
			return {
				outcomeKind: "ok",
				result: { subscribed: true },
				changes: [{ t: "board_subscribe", threadId: String(a.threadId ?? "") }],
				audience: ["*"],
			};
		}

		default:
			throw new RefusalSignal("unknown_operation", {
				detail: `Operation '${request.op}' is not registered in the project catalogue.`,
			});
	}
}

interface QueuedApplyJob {
	readonly request: ApplyRequest;
	readonly deferred: Deferred.Deferred<ProjectOutcome, HomeFailure>;
}

interface PublishedProjectFrame {
	readonly frame: ProjectFrame;
	readonly audience: readonly string[];
}

export interface ProjectHomeOptions {
	readonly queueCapacity?: number;
	readonly pubSubCapacity?: number;
	readonly grantVerifyKey?: ProjectGrantKey;
	readonly grantAlgorithms?: readonly string[];
	readonly expectedIssuer?: string;
	readonly expectedAudience?: string;
}

export function makeProjectHomeService(
	conn: SqliteConnection,
	options: ProjectHomeOptions = {},
): Effect.Effect<ProjectHomeService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const queue = yield* Queue.bounded<QueuedApplyJob>(options.queueCapacity ?? 256);
		const pubSub = yield* PubSub.sliding<PublishedProjectFrame>(options.pubSubCapacity ?? 4096);

		const executeApply = (request: ApplyRequest): Effect.Effect<ProjectOutcome, HomeFailure> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				let verifiedGrant = request.grant;
				if (
					(MISSION_OPERATIONS.has(request.op) ||
						[
							"memory_write",
							"executive_principal_set",
							"executive_principal_revoke",
							"work_review",
							"work_review_assign",
							"decision_answer",
							"work_evidence",
							"work_close",
						].includes(request.op)) &&
					!options.grantVerifyKey
				)
					return makeProjectRefusal("invalid_grant", {
						detail: "This operation requires a signed Home grant.",
					});
				// invariant(AD-26/Auth): fail closed whenever a verification key is configured; never accept unsigned request.grant when grantToken is absent.
				const grantVerifyKey = options.grantVerifyKey;
				if (grantVerifyKey !== undefined) {
					const grantToken = request.grantToken;
					if (grantToken === undefined || grantToken.trim().length === 0) {
						return makeProjectRefusal("invalid_grant", {
							detail: "Signed grant token is required when grant verification is enabled.",
						});
					}
					const verifiedOutcome = yield* Effect.tryPromise({
						try: () =>
							verifyProjectGrantToken(grantToken, grantVerifyKey, {
								...(options.grantAlgorithms !== undefined
									? { algorithms: options.grantAlgorithms }
									: {}),
								...(options.expectedIssuer !== undefined
									? { expectedIssuer: options.expectedIssuer }
									: {}),
								...(options.expectedAudience !== undefined
									? { expectedAudience: options.expectedAudience }
									: {}),
								nowMs,
							}),
						catch: (error) => {
							const code =
								typeof error === "object" && error !== null && "code" in error
									? String((error as { readonly code?: unknown }).code)
									: "";
							const name = error instanceof Error ? error.name : "";
							const isExpired = code === "ERR_JWT_EXPIRED" || name === "JWTExpired";
							return {
								expired: isExpired,
								message: error instanceof Error ? error.message : String(error),
							};
						},
					}).pipe(
						Effect.map((grant) => ({ ok: true as const, grant })),
						Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
					);
					if (!verifiedOutcome.ok) {
						return makeProjectRefusal(
							verifiedOutcome.err.expired ? "stale_grant" : "invalid_grant",
							{
								detail: verifiedOutcome.err.expired
									? "Signed grant token has expired."
									: `Signed grant token verification failed: ${verifiedOutcome.err.message}`,
							},
						);
					}
					verifiedGrant = verifiedOutcome.grant;
				}

				const idempotencyKey = `req:${request.requestId}`;
				const callerDigest = digestJson({
					actorId: verifiedGrant.actorId,
					seat: verifiedGrant.seat,
					seatId: verifiedGrant.seatId ?? null,
					threadId: verifiedGrant.threadId,
				});
				const callDigest = digestJson({
					op: request.op,
					args: request.args,
					interactionId: request.interactionId ?? null,
				});

				const savepointResult = yield* runSyncSavepointOutcome(
					conn,
					"project_apply",
					(
						tx,
					): { readonly outcome: ProjectOutcome; readonly published?: PublishedProjectFrame } => {
						if (request.op === "memory_write") memoryAuthority(tx, verifiedGrant, request.op);
						if (MISSION_OPERATIONS.has(request.op))
							requireActorPlacement(tx, verifiedGrant, request.op);
						// invariant(AD-26/Admission): check matching receipt before deleted-record, catalogue, argument, or version checks.
						verifyReservedRequest(tx, { ...request, grant: verifiedGrant });
						const prior = tx.get<{
							readonly caller_digest: string;
							readonly call_digest: string;
							readonly response_json: string;
							readonly op_seq: number;
						}>(
							"SELECT caller_digest, call_digest, response_json, op_seq FROM receipts WHERE idempotency_key = ?",
							idempotencyKey,
						);
						if (prior) {
							if (prior.caller_digest !== callerDigest || prior.call_digest !== callDigest) {
								throw new RefusalSignal("idempotency_conflict", {
									detail: `Request '${request.requestId}' already committed with different caller or arguments.`,
									current: { opSeq: prior.op_seq } as JsonObject,
								});
							}
							const saved = JSON.parse(prior.response_json) as ProjectOutcome;
							if (saved.status === "ok" || saved.status === "needs_owner") {
								return { outcome: { ...saved, replayed: true } };
							}
							return { outcome: saved };
						}

						// invariant(AD-26/Auth): always run full caller/grant admission before checking closed-interaction replay.
						checkGrantAdmission(
							tx,
							verifiedGrant,
							request.op,
							nowMs,
							options.expectedIssuer,
							request.args,
						);

						if (request.interactionId !== undefined) {
							const closedInteraction = tx.get<{
								readonly response_json: string;
								readonly op: string;
								readonly op_seq: number;
							}>(
								"SELECT response_json, op, op_seq FROM receipts WHERE interaction_id = ? AND interaction_closed = 1 ORDER BY op_seq DESC LIMIT 1",
								request.interactionId,
							);
							if (closedInteraction) {
								// invariant(AD-26/Auth): enforce admission and decision authority strictly against the stored receipt op and record, never caller-supplied request.args.
								checkGrantAdmission(
									tx,
									verifiedGrant,
									closedInteraction.op,
									nowMs,
									options.expectedIssuer,
								);
								const saved = JSON.parse(closedInteraction.response_json) as ProjectOutcome;
								if (
									closedInteraction.op === "decision_answer" ||
									closedInteraction.op === "decision_default" ||
									closedInteraction.op === "decision_withdraw"
								) {
									const storedDecId =
										saved.status === "ok" || saved.status === "needs_owner"
											? typeof saved.result.decisionId === "string"
												? saved.result.decisionId
												: ""
											: "";
									const decRow = storedDecId
										? tx.get<{ readonly authority: string }>(
												"SELECT authority FROM decisions WHERE id = ?",
												storedDecId,
											)
										: undefined;
									if (!decRow || decRow.authority === "owner") {
										const allowedOwner =
											verifiedGrant.seat === "owner" ||
											(verifiedGrant.seat === "chief" &&
												(verifiedGrant.allowedOps.includes("decision_answer") ||
													verifiedGrant.allowedOps.includes("*")));
										if (!allowedOwner) {
											throw new RefusalSignal("wrong_seat", {
												detail: "Only owner or authorized Chief may access closed owner decision.",
											});
										}
									} else if (
										decRow.authority === "manager" &&
										verifiedGrant.seat !== "owner" &&
										verifiedGrant.seat !== "chief" &&
										verifiedGrant.seat !== "manager"
									) {
										throw new RefusalSignal("wrong_seat", {
											detail: "Staff seat cannot access manager decision replay.",
										});
									}
								} else if (
									closedInteraction.op === "work_owner_accept" &&
									verifiedGrant.seat !== "owner"
								) {
									throw new RefusalSignal("wrong_seat", {
										detail: "Only owner can replay owner acceptance interactions.",
									});
								}
								const evRow = tx.get<{ readonly audience_json: string }>(
									"SELECT audience_json FROM event_log WHERE seq = ?",
									closedInteraction.op_seq,
								);
								if (evRow) {
									const evAudience = JSON.parse(evRow.audience_json) as readonly string[];
									if (!isAudienceVisible(evAudience, verifiedGrant.audience)) {
										throw new RefusalSignal("out_of_scope", {
											detail: "Caller audience does not have access to this closed interaction.",
										});
									}
								}
								if (saved.status === "ok" || saved.status === "needs_owner") {
									return { outcome: { ...saved, replayed: true } };
								}
								return { outcome: saved };
							}
						}

						const metaBefore = readProjectMeta(tx);
						const maxEventRow = tx.get<{ readonly max_seq: number | null }>(
							"SELECT MAX(seq) AS max_seq FROM event_log",
						);
						const predecessorSeq = Math.max(metaBefore?.op_seq ?? 0, maxEventRow?.max_seq ?? 0);
						const nextSeq = predecessorSeq + 1;
						const homeEpoch = metaBefore?.home_epoch ?? 1;

						const executed = executeCatalogueOpSync(
							tx,
							{ ...request, grant: verifiedGrant },
							nextSeq,
							nowMs,
						);
						if (request.op === "project_init" && !metaBefore) persistDeletionWatermark(conn);
						if (request.op === "memory_write" && request.args.action === "forget")
							invalidateDeletionWatermark(conn);

						if (executed.noOp === true) {
							const noOpOutcome: ProjectOutcome = {
								status: "ok",
								opSeq: predecessorSeq,
								replayed: false,
								result: executed.result,
							};
							tx.run(
								`INSERT INTO receipts(
									idempotency_key, request_id, caller_digest, call_digest, op, status,
									response_json, op_seq, interaction_id, interaction_closed, created_at
								) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
								idempotencyKey,
								request.requestId,
								callerDigest,
								callDigest,
								request.op,
								noOpOutcome.status,
								canonicalJson(noOpOutcome),
								predecessorSeq,
								request.interactionId ?? null,
								executed.closedInteraction === true ? 1 : 0,
								nowMs,
							);
							return { outcome: noOpOutcome };
						}

						// invariant(AD-26/EventLog): op_seq advances atomically in lockstep with event_log.seq.
						tx.run(
							"UPDATE project_meta SET op_seq = ?, updated_at = ? WHERE op_seq < ?",
							nextSeq,
							nowMs,
							nextSeq,
						);

						const outcome: ProjectOutcome =
							executed.outcomeKind === "needs_owner"
								? {
										status: "needs_owner",
										opSeq: nextSeq,
										replayed: false,
										decisionId: executed.decisionId ?? "",
										result: executed.result,
									}
								: {
										status: "ok",
										opSeq: nextSeq,
										replayed: false,
										result: executed.result,
									};

						const eventPayload = {
							seq: nextSeq,
							predecessorSeq,
							homeEpoch,
							op: request.op,
							actorId: verifiedGrant.actorId,
							requestId: request.requestId,
							changes: executed.changes,
							createdAt: nowMs,
						};
						const eventBytes = canonicalBytes(eventPayload);

						tx.run(
							`INSERT INTO event_log(seq, op, actor_id, request_id, changes_json, event_bytes, audience_json, created_at)
							 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
							nextSeq,
							request.op,
							verifiedGrant.actorId,
							request.requestId,
							canonicalJson(executed.changes),
							eventBytes,
							canonicalJson(executed.audience),
							nowMs,
						);

						tx.run(
							`INSERT INTO receipts(
								idempotency_key, request_id, caller_digest, call_digest, op, status,
								response_json, op_seq, interaction_id, interaction_closed, created_at
							) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							idempotencyKey,
							request.requestId,
							callerDigest,
							callDigest,
							request.op,
							outcome.status,
							canonicalJson(outcome),
							nextSeq,
							request.interactionId ?? null,
							executed.closedInteraction === true ? 1 : 0,
							nowMs,
						);

						return {
							outcome,
							published: {
								frame: {
									seq: nextSeq,
									predecessorSeq,
									homeEpoch,
									op: request.op,
									actorId: verifiedGrant.actorId,
									requestId: request.requestId,
									changes: executed.changes,
									eventBytes,
									createdAt: nowMs,
								},
								audience: executed.audience,
							},
						};
					},
				).pipe(
					Effect.mapError(
						(error) => new HomeFailure({ code: "storage_error", message: error.message }),
					),
				);

				if (!savepointResult.ok) {
					return savepointResult.refusal;
				}
				if (savepointResult.value.published !== undefined) {
					yield* PubSub.publish(pubSub, savepointResult.value.published);
				}
				return savepointResult.value.outcome;
			});

		yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					const job = yield* Queue.take(queue);
					const exit = yield* Effect.exit(executeApply(job.request));
					yield* Deferred.done(job.deferred, exit);
				}),
			),
		);

		yield* Effect.addFinalizer(() =>
			Effect.all([Queue.shutdown(queue), PubSub.shutdown(pubSub)], { discard: true }),
		);

		const read = (request: ScopedRead): Effect.Effect<ProjectReadPage, ReadFailure> =>
			conn
				.readQueryOnly((tx) => {
					const meta = readProjectMeta(tx);
					if (!meta) {
						throw new ReadFailure({
							code: "storage_error",
							message: "Project home not initialized.",
						});
					}
					const records = homeViewRecords(tx, meta.id, request);

					const page = projectAudienceBoundedPage({
						records,
						callerAudience: request.callerAudience,
						binding: {
							projectId: meta.id,
							view: request.view,
							asOfSeq: meta.op_seq,
							...(request.query !== undefined ? { query: request.query } : {}),
							...(request.subject !== undefined ? { subject: request.subject } : {}),
							...(request.period !== undefined ? { period: request.period } : {}),
						},
						...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
						...(request.limit !== undefined ? { limit: request.limit } : {}),
						...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
					});

					return {
						projectId: meta.id,
						homeEpoch: meta.home_epoch,
						headSeq: meta.op_seq,
						page,
					};
				})
				.pipe(
					Effect.mapError((error) =>
						error instanceof ReadFailure
							? error
							: new ReadFailure({ code: "storage_error", message: error.message }),
					),
				);

		const observe = (cursor: ProjectCursor): Stream.Stream<ProjectFrame, ReadFailure> =>
			Stream.unwrap(
				Effect.gen(function* () {
					// invariant(AD-26/Observe): subscribe to live PubSub before reading backlog so zero frames are dropped between snapshot and tail.
					const subscription = yield* PubSub.subscribe(pubSub);
					const backlogOutcome = yield* conn
						.readQueryOnly((tx) => {
							const meta = readProjectMeta(tx);
							if (
								meta &&
								cursor.expectedEpoch !== undefined &&
								cursor.expectedEpoch !== meta.home_epoch
							) {
								return {
									ok: false as const,
									failure: new ReadFailure({
										code: "cursor_reset",
										message: `Epoch changed from ${cursor.expectedEpoch} to ${meta.home_epoch}.`,
										reason: "epoch_changed",
									}),
								};
							}
							const epoch = meta?.home_epoch ?? 1;
							const rows = tx.all<{
								readonly seq: number;
								readonly op: string;
								readonly actor_id: string;
								readonly request_id: string;
								readonly changes_json: string;
								readonly event_bytes: Uint8Array;
								readonly audience_json: string;
								readonly created_at: number;
							}>(
								"SELECT seq, op, actor_id, request_id, changes_json, event_bytes, audience_json, created_at FROM event_log WHERE seq > ? ORDER BY seq ASC",
								cursor.fromSeq,
							);
							const lastRow = rows.at(-1);
							const maxSeq = lastRow !== undefined ? lastRow.seq : cursor.fromSeq;
							const visible: ProjectFrame[] = [];
							for (const r of rows) {
								const rowAudience = JSON.parse(r.audience_json) as readonly string[];
								if (!isAudienceVisible(rowAudience, cursor.callerAudience)) continue;
								visible.push({
									seq: r.seq,
									predecessorSeq: r.seq - 1,
									homeEpoch: epoch,
									op: r.op,
									actorId: r.actor_id,
									requestId: r.request_id,
									changes: JSON.parse(r.changes_json) as readonly unknown[],
									eventBytes: new Uint8Array(r.event_bytes),
									createdAt: r.created_at,
								});
							}
							return { ok: true as const, value: { maxSeq, visible } };
						})
						.pipe(
							Effect.mapError((error) =>
								error instanceof ReadFailure
									? error
									: new ReadFailure({ code: "storage_error", message: error.message }),
							),
						);
					if (!backlogOutcome.ok) {
						return yield* Effect.fail(backlogOutcome.failure);
					}
					const backlogResult = backlogOutcome.value;

					let lastEmittedSeq = backlogResult.maxSeq;
					const live = Stream.fromSubscription(subscription).pipe(
						Stream.mapEffect((entry): Effect.Effect<readonly ProjectFrame[], ReadFailure> => {
							if (
								cursor.expectedEpoch !== undefined &&
								entry.frame.homeEpoch !== cursor.expectedEpoch
							) {
								return Effect.fail(
									new ReadFailure({
										code: "cursor_reset",
										message: `Epoch changed from ${cursor.expectedEpoch} to ${entry.frame.homeEpoch}.`,
										reason: "epoch_changed",
									}),
								);
							}
							if (entry.frame.seq <= lastEmittedSeq) {
								return Effect.succeed([]);
							}
							// invariant(AD-26/Observe): backfill any seq gap caused by sliding PubSub backpressure from SQLite, or fail with cursor_reset if rows are unavailable.
							if (entry.frame.seq > lastEmittedSeq + 1) {
								const fromMissing = lastEmittedSeq;
								const targetSeq = entry.frame.seq;
								return conn
									.readQueryOnly((tx) => {
										const meta = readProjectMeta(tx);
										if (
											meta &&
											cursor.expectedEpoch !== undefined &&
											cursor.expectedEpoch !== meta.home_epoch
										) {
											return {
												ok: false as const,
												failure: new ReadFailure({
													code: "cursor_reset",
													message: `Epoch changed from ${cursor.expectedEpoch} to ${meta.home_epoch}.`,
													reason: "epoch_changed",
												}),
											};
										}
										const epoch = meta?.home_epoch ?? entry.frame.homeEpoch;
										const rows = tx.all<{
											readonly seq: number;
											readonly op: string;
											readonly actor_id: string;
											readonly request_id: string;
											readonly changes_json: string;
											readonly event_bytes: Uint8Array;
											readonly audience_json: string;
											readonly created_at: number;
										}>(
											"SELECT seq, op, actor_id, request_id, changes_json, event_bytes, audience_json, created_at FROM event_log WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
											fromMissing,
											targetSeq,
										);
										const expectedCount = targetSeq - fromMissing;
										if (
											rows.length !== expectedCount ||
											rows[0]?.seq !== fromMissing + 1 ||
											rows[rows.length - 1]?.seq !== targetSeq
										) {
											return {
												ok: false as const,
												failure: new ReadFailure({
													code: "cursor_reset",
													message: `Subscriber lagged: expected seq ${fromMissing + 1}..${targetSeq}, found ${rows.length} rows.`,
													reason: "subscriber_lagged",
												}),
											};
										}
										const backfilled: ProjectFrame[] = [];
										for (const r of rows) {
											const rowAudience = JSON.parse(r.audience_json) as readonly string[];
											if (!isAudienceVisible(rowAudience, cursor.callerAudience)) continue;
											backfilled.push({
												seq: r.seq,
												predecessorSeq: r.seq - 1,
												homeEpoch: epoch,
												op: r.op,
												actorId: r.actor_id,
												requestId: r.request_id,
												changes: JSON.parse(r.changes_json) as readonly unknown[],
												eventBytes: new Uint8Array(r.event_bytes),
												createdAt: r.created_at,
											});
										}
										return { ok: true as const, frames: backfilled };
									})
									.pipe(
										Effect.mapError((error) =>
											error instanceof ReadFailure
												? error
												: new ReadFailure({ code: "storage_error", message: error.message }),
										),
										Effect.flatMap((res) => {
											if (!res.ok) return Effect.fail(res.failure);
											lastEmittedSeq = targetSeq;
											return Effect.succeed(res.frames);
										}),
									);
							}
							lastEmittedSeq = entry.frame.seq;
							if (!isAudienceVisible(entry.audience, cursor.callerAudience)) {
								return Effect.succeed([]);
							}
							return Effect.succeed([entry.frame]);
						}),
						Stream.flatMap((frames) => Stream.fromIterable(frames)),
					);
					return Stream.concat(Stream.fromIterable(backlogResult.visible), live);
				}),
			);

		return {
			connection: conn,
			apply: (request) =>
				Effect.gen(function* () {
					const deferred = yield* Deferred.make<ProjectOutcome, HomeFailure>();
					const offered = yield* Queue.offer(queue, { request, deferred });
					if (!offered) {
						return yield* Effect.fail(
							new HomeFailure({ code: "queue_closed", message: "ProjectHome queue is closed." }),
						);
					}
					const response = yield* Deferred.await(deferred);
					if (response.status !== "ok") return response;
					const settled = yield* settleMemoryWrite(conn, request).pipe(
						Effect.mapError((e) => new HomeFailure({ code: "storage_error", message: e.message })),
					);
					return settled ? { ...response, result: { ...response.result, ...settled } } : response;
				}),
			read,
			observe,
		};
	});
}

export function openProjectHomeScoped(
	dbPath: string,
	options: ProjectHomeOptions = {},
): Effect.Effect<ProjectHomeService, ProjectStorageError, Scope.Scope> {
	return Effect.gen(function* () {
		const conn = yield* openProjectDatabase(dbPath);
		return yield* makeProjectHomeService(conn, options);
	});
}
