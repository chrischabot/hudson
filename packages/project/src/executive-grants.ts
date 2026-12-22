import { canonicalJson } from "@hudson/protocol/canonical";
import {
	type CoordinatorStateDoc,
	CoordinatorStateDocSchema,
	type DelegatedCapabilityGrant,
	DelegatedCapabilityGrantSchema,
} from "@hudson/protocol/frontstage";
import { HostId, PositiveInt, ThreadId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { LEADING_OPS, WORK_ASK_OPS } from "./agent-tables.ts";
import type { ApplyRequest, ProjectGrantClaims } from "./home.ts";
import { pathsFor } from "./mission-paths.ts";
import { RefusalSignal } from "./refusals.ts";
import { WORK_REVIEW_POLICIES_DDL } from "./work-policy.ts";
export const principalDdl = [
	`CREATE TABLE executive_principals (
		scope TEXT NOT NULL, seat_id TEXT NOT NULL, role TEXT NOT NULL,
		thread_id TEXT NOT NULL, workspace TEXT NOT NULL, activated_ms INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL CHECK(generation>0),
		permissions TEXT NOT NULL CHECK(json_type(permissions)='array'),
		audience TEXT NOT NULL CHECK(json_type(audience)='array' AND json_array_length(audience)>0),
		active INTEGER NOT NULL CHECK(active IN (0,1)), PRIMARY KEY(scope,seat_id), UNIQUE(scope,thread_id)
	) STRICT`,
	`CREATE UNIQUE INDEX executive_ops_seat ON executive_principals(scope) WHERE role='ops' AND active=1`,
];

export const reviewDdl = [
	`ALTER TABLE decisions ADD COLUMN effect_approval TEXT CHECK(effect_approval IS NULL OR json_valid(effect_approval))`,
	`CREATE TABLE work_review_assignments (
		id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(id),
		revision INTEGER NOT NULL, run_id TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES work_evidence(id),
		artifact_digest TEXT NOT NULL, reviewer_seat_id TEXT NOT NULL REFERENCES staff_seats(id),
		reviewer_generation INTEGER NOT NULL, reviewer_thread_id TEXT NOT NULL
	) STRICT`,
	`ALTER TABLE work_reviews ADD COLUMN assignment_id TEXT REFERENCES work_review_assignments(id)`,
	WORK_REVIEW_POLICIES_DDL,
];

const frontstagePermissions = <S extends string>(snapshot: S) =>
	[
		"prd_update",
		"checklist_update",
		"goal_update",
		"staff_hire",
		"staff_charter_update",
		"schedule_set",
		"ui_render",
		"html_render",
		"suggest_replies",
		"candidate_inbox",
		"candidate_promote",
		snapshot,
		"inspect_backstage",
		"history_search",
		"history_read",
		"memory_write",
		"memory_read",
		"mission_dispatch",
		"decision_propose",
		"requested_briefing",
		"owner_status_update",
		"tool_search",
		"events_ack",
		"events_snooze",
		"events_mute",
		"events_subscribe",
		"events_unsubscribe",
		"events_policy",
		"events_record",
		...WORK_ASK_OPS,
		...LEADING_OPS,
	] as const;
const executivePermissions = {
	ops: [
		"candidate_inbox",
		"candidate_filter",
		"connector_read",
		"connector_prepare",
		"connector_reconcile",
		"mission_dispatch",
		"mission_cancel",
		"mission_steer",
		"history_read",
		"history_search",
		"fast_path",
		"prepare_commit",
		"fast_path_finish",
	],
	mission: [
		"work_create",
		"work_assign",
		"work_review_assign",
		"work_close",
		"connector_read",
		"connector_prepare",
		"connector_reconcile",
		"effect_receipts",
		"mission_effect",
		"spawn_agent",
		"await",
		"send_input",
		"close_agent",
		"mission_settle",
		"mission_prepare_settlement",
		"mission_artifact_read",
		"mission_member_result",
		"history_search",
		"history_read",
		...WORK_ASK_OPS,
	],
	dream: ["history_search", "history_read", "memory_write", "memory_read"],
	chief: frontstagePermissions("account_snapshot"),
	manager: frontstagePermissions("project_snapshot"),
} as const;
type PrincipalRole = keyof typeof executivePermissions;
export const DIRECT_RUN_OPS: readonly string[] = [
	"fast_path",
	"prepare_commit",
	"fast_path_finish",
	"connector_read",
	"connector_prepare",
	"connector_reconcile",
];
export function admitPrincipal(tx: SqliteReadSyncTx, grant: ProjectGrantClaims, op: string) {
	if (!Object.hasOwn(executivePermissions, grant.seat) || grant.audience.length === 0)
		throw new RefusalSignal("wrong_seat");
	const row = tx.get<{
		generation: number;
		thread_id: string;
		role: string;
		workspace: string;
		permissions: string;
		audience: string;
	}>(
		"SELECT * FROM executive_principals WHERE scope=? AND seat_id=? AND active=1",
		grant.projectId,
		grant.seatId ?? "",
	);
	const recipients: readonly string[] = row ? JSON.parse(row.audience) : [];
	if (
		grant.seat === "ops" &&
		!DIRECT_RUN_OPS.includes(op) &&
		tx.get(
			"SELECT 1 FROM executive_direct_runs WHERE scope=? AND thread=? AND generation=? AND state='direct'",
			grant.projectId,
			grant.threadId,
			grant.generation ?? 0,
		)
	)
		throw new RefusalSignal("invalid_grant");
	if (
		!row ||
		row.thread_id !== grant.threadId ||
		row.role !== grant.seat ||
		row.generation !== grant.generation ||
		row.workspace !== grant.workspace ||
		(grant.actorPlacement &&
			!tx.get(
				"SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?",
				grant.threadId,
				grant.actorPlacement.hostId,
				grant.actorPlacement.epoch,
			) &&
			op !== "mission_dispatch") ||
		!grant.allowedOps.includes(op) ||
		!JSON.parse(row.permissions).includes(op) ||
		!grant.audience.every((id) => recipients.includes(id))
	)
		throw new RefusalSignal("invalid_grant");
}
export function provisionPrincipal(
	tx: SqliteSyncTx,
	scope: string,
	role: PrincipalRole,
	thread: string,
	audience: readonly string[],
	seatId: string = `${role}:${scope}`,
	generation = 1,
	activatedMs = 0,
) {
	const workspace = `threads/${thread}/workspace`;
	tx.run(
		`INSERT INTO executive_principals(scope,seat_id,role,thread_id,workspace,generation,permissions,audience,active,activated_ms)
		VALUES(?,?,?,?,?,?,?,?,1,?) ON CONFLICT(scope,seat_id) DO NOTHING`,
		scope,
		seatId,
		role,
		thread,
		workspace,
		generation,
		canonicalJson(executivePermissions[role]),
		canonicalJson([...new Set(audience)].sort()),
		activatedMs,
	);
}
export function verifyReservedRequest(tx: SqliteReadSyncTx, request: ApplyRequest) {
	const change = tx.get<{ args: string; operation: string }>(
		"SELECT operation,source_args AS args FROM seat_changes WHERE scope=? AND request_id=?",
		request.grant.projectId,
		request.requestId,
	);
	if (
		change &&
		(request.op !== change.operation ||
			(request.grant.seat !== "owner" && request.grant.seat !== "system") ||
			canonicalJson(request.args) !== change.args)
	)
		throw new RefusalSignal("idempotency_conflict");
}
export function principalCommand(tx: SqliteSyncTx, request: ApplyRequest, now: number) {
	if (request.grant.seat !== "owner" && request.grant.seat !== "system")
		throw new RefusalSignal("wrong_seat");
	const args = request.args,
		scope = request.grant.projectId;
	const pending = tx.get<{
		request_id: string;
		operation: string;
		ready: number;
		generation: number;
		thread: string;
		command: string;
		args: string;
	}>(
		"SELECT *,source_args AS args FROM seat_changes WHERE scope=? AND seat=?",
		scope,
		request.op === "executive_principal_revoke"
			? String(args.seatId)
			: `${String(args.role)}:${scope}`,
	);
	if (
		pending &&
		(pending.operation !== request.op || pending.request_id !== request.requestId || !pending.ready)
	)
		throw new RefusalSignal("stale_grant");
	if (request.op === "executive_principal_revoke") {
		if (
			!pending ||
			pending.args !== canonicalJson(args) ||
			pending.generation !== Number(args.generation) + 1 ||
			typeof args.seatId !== "string" ||
			!Number.isSafeInteger(args.generation) ||
			!tx.run(
				"UPDATE executive_principals SET active=0,generation=generation+1 WHERE scope=? AND seat_id=? AND generation=? AND active=1",
				scope,
				args.seatId,
				Number(args.generation),
			).changes
		)
			throw new RefusalSignal("stale_grant");
		tx.run("DELETE FROM seat_changes WHERE scope=? AND request_id=?", scope, request.requestId);
		return { seatId: args.seatId, revoked: true };
	}
	const data = Schema.decodeUnknownOption(
		Schema.Struct({
			role: Schema.Literals(["ops", "chief", "manager", "dream"]),
			threadId: ThreadId,
			expectedGeneration: Schema.optionalKey(PositiveInt),
			placement: Schema.optionalKey(Schema.Struct({ hostId: HostId, epoch: PositiveInt })),
			audience: Schema.Array(Schema.NonEmptyString).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(64),
			),
		}),
	)(pending ? JSON.parse(pending.command) : args);
	if (data._tag === "None") throw new RefusalSignal("invalid_args");
	const { role, threadId } = data.value;
	const audience = canonicalJson([...new Set(data.value.audience)].sort());
	if (
		(role === "manager" && scope.startsWith("acct_")) ||
		(role === "chief" && !scope.startsWith("acct_"))
	)
		throw new RefusalSignal("wrong_seat");
	const seatId = `${role}:${scope}`;
	const exists = tx.get(
		"SELECT 1 FROM executive_principals WHERE scope=? AND seat_id=?",
		scope,
		seatId,
	);
	if (!exists || data.value.expectedGeneration !== undefined) {
		if (
			!pending ||
			pending.args !== canonicalJson(args) ||
			pending.thread !== threadId ||
			pending.generation !== (data.value.expectedGeneration ?? 0) + 1 ||
			!data.value.placement
		)
			throw new RefusalSignal("stale_grant");
	}
	if (data.value.expectedGeneration !== undefined) {
		if (
			!tx.run(
				"UPDATE executive_principals SET active=1,activated_ms=max(activated_ms+1,?),generation=generation+1,thread_id=?,workspace=?,audience=? WHERE scope=? AND seat_id=? AND role=? AND generation=?",
				now,
				threadId,
				`threads/${threadId}/workspace`,
				audience,
				scope,
				seatId,
				role,
				data.value.expectedGeneration,
			).changes
		)
			throw new RefusalSignal("stale_grant");
	} else provisionPrincipal(tx, scope, role, threadId, data.value.audience, seatId, 1, now);
	const row = tx.get<{
		active: number;
		generation: number;
		thread_id: string;
		audience: string;
		role: string;
	}>("SELECT * FROM executive_principals WHERE scope=? AND seat_id=?", scope, seatId);
	if (
		!row ||
		row.role !== role ||
		row.audience !== audience ||
		row.thread_id !== threadId ||
		!row.active
	)
		throw new RefusalSignal("stale_grant");
	if (data.value.placement) {
		const place = data.value.placement;
		if (pending)
			tx.run(
				"INSERT INTO mission_placements(thread_id,host_id,epoch) VALUES(?,?,?) ON CONFLICT(thread_id) DO NOTHING",
				threadId,
				place.hostId,
				place.epoch,
			);
		if (
			!tx.get(
				"SELECT 1 FROM mission_placements WHERE thread_id=? AND host_id=? AND epoch=?",
				threadId,
				place.hostId,
				place.epoch,
			)
		)
			throw new RefusalSignal("stale_grant");
	}
	if (pending)
		tx.run(
			"DELETE FROM seat_changes WHERE scope=? AND seat=? AND request_id=?",
			scope,
			seatId,
			request.requestId,
		);
	return { seatId, generation: row.generation };
}

export const directDdl = [
	`CREATE TABLE executive_direct_runs(
		id TEXT PRIMARY KEY,scope TEXT NOT NULL,thread TEXT NOT NULL,seat_id TEXT NOT NULL,generation INTEGER NOT NULL,
		cause TEXT NOT NULL UNIQUE,deadline_ms INTEGER NOT NULL,started_ms INTEGER NOT NULL,brief TEXT NOT NULL,
		host TEXT NOT NULL,epoch INTEGER NOT NULL,mission TEXT NOT NULL UNIQUE,mission_thread TEXT NOT NULL UNIQUE,
		calls INTEGER NOT NULL DEFAULT 0 CHECK(calls BETWEEN 0 AND 8),returned_bytes INTEGER NOT NULL DEFAULT 0 CHECK(returned_bytes BETWEEN 0 AND 8192),
		state TEXT NOT NULL CHECK(state IN ('direct','mission','complete')),reason TEXT) STRICT`,
	`CREATE TABLE executive_forget_receipts(host TEXT NOT NULL,source_home TEXT NOT NULL,thread_id TEXT NOT NULL,entry_id INTEGER NOT NULL,start_byte INTEGER NOT NULL,end_byte INTEGER NOT NULL,PRIMARY KEY(host,source_home,thread_id,entry_id,start_byte,end_byte)) STRICT`,
	`CREATE TABLE executive_direct_calls(run TEXT NOT NULL REFERENCES executive_direct_runs(id),request_id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(run,request_id)) STRICT`,
	`CREATE INDEX direct_deadlines ON executive_direct_runs(state,deadline_ms)`,
	`CREATE TABLE executive_effects(scope TEXT NOT NULL,effect_key TEXT NOT NULL,run TEXT NOT NULL REFERENCES executive_direct_runs(id),digest TEXT NOT NULL,
		state TEXT NOT NULL CHECK(state IN ('unknown','failed','committed','denied','held')),result TEXT,bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,effect_key)) STRICT`,
	`CREATE TABLE executive_capabilities(scope TEXT NOT NULL,effect_key TEXT NOT NULL,beneficiary TEXT NOT NULL,generation INTEGER NOT NULL,digest TEXT NOT NULL,expires_ms INTEGER NOT NULL,
		authority_ref TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN(0,1)),PRIMARY KEY(scope,effect_key)) STRICT`,
];

const WRITE_OPERATIONS = new Set([
	"apply_patch",
	"write",
	"edit",
	"git_commit",
	"publish",
	"workspace_handoff",
	"workspace_sync",
]);

const BUILD_OR_DISPATCH_OPERATIONS = new Set([
	...WRITE_OPERATIONS,
	"mission_dispatch",
	"spawn_agent",
	"work_assign",
]);

function ensureDelegatedGrantTables(tx: SqliteSyncTx): void {
	tx.run(
		`CREATE TABLE IF NOT EXISTS delegated_capability_grants(grant_id TEXT PRIMARY KEY,scope TEXT NOT NULL,mission_id TEXT NOT NULL,thread_id TEXT NOT NULL,role_id TEXT NOT NULL,stage TEXT NOT NULL,read_only INTEGER NOT NULL CHECK(read_only IN (0,1)),owned_paths_json TEXT NOT NULL CHECK(json_valid(owned_paths_json)),plan_built INTEGER NOT NULL DEFAULT 1 CHECK(plan_built IN (0,1)),plan_revision INTEGER,base_branch TEXT,worktree_path TEXT,expires_ms INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT`,
	);
	tx.run(
		"CREATE INDEX IF NOT EXISTS idx_delegated_grants_thread ON delegated_capability_grants(scope,thread_id,revoked)",
	);
}

function ensureCoordinatorStateTable(tx: SqliteSyncTx): void {
	tx.run(
		`CREATE TABLE IF NOT EXISTS coordinator_state_docs(scope TEXT NOT NULL,mission_id TEXT NOT NULL,thread_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),doc_json TEXT NOT NULL CHECK(json_valid(doc_json)),updated_ms INTEGER NOT NULL,PRIMARY KEY(scope,thread_id)) STRICT, WITHOUT ROWID`,
	);
}

function hasGrantsTable(tx: SqliteReadSyncTx): boolean {
	return (
		tx.get(
			"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='delegated_capability_grants'",
		) !== undefined
	);
}

function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
	return a.some((p) =>
		b.some(
			(q) => p === "" || q === "" || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`),
		),
	);
}

function normalizePathValue(targetPath: string): string {
	const cleaned = targetPath.replaceAll("\\", "/").replace(/\/+/gu, "/").replace(/^\.\//u, "");
	return cleaned.replace(/\/+$/u, "");
}

function pathWithinOwned(targetPath: string, ownedPaths: readonly string[]): boolean {
	if (ownedPaths.length === 0) return false;
	const normalized = normalizePathValue(targetPath);
	if (!normalized || normalized.startsWith("../") || normalized === "..") return false;
	return ownedPaths.some(
		(root) => root === "" || normalized === root || normalized.startsWith(`${root}/`),
	);
}

export function issueDelegatedGrant(
	tx: SqliteSyncTx,
	input: DelegatedCapabilityGrant,
	nowMs: number,
	excludeThreadIds?: readonly string[],
): DelegatedCapabilityGrant {
	ensureDelegatedGrantTables(tx);
	const decoded = Schema.decodeUnknownOption(DelegatedCapabilityGrantSchema)(input);
	if (decoded._tag === "None") {
		throw new RefusalSignal("invalid_args", { detail: "Invalid DelegatedCapabilityGrant." });
	}
	const grant = decoded.value;
	if (
		grant.baseBranch !== undefined &&
		(grant.baseBranch.startsWith("-") || /[\0\r\n]/u.test(grant.baseBranch))
	) {
		throw new RefusalSignal("invalid_args", {
			detail: "Invalid baseBranch in DelegatedCapabilityGrant.",
		});
	}
	const isReviewer = grant.roleId === "reviewer" || grant.stage === "review";
	const normalizedPaths = pathsFor(grant.ownedPaths);
	if (isReviewer && (!grant.readOnly || normalizedPaths.length > 0)) {
		throw new RefusalSignal("invalid_grant", {
			detail: "Reviewer grants must be readOnly with empty ownedPaths.",
		});
	}
	if (grant.readOnly && normalizedPaths.length > 0) {
		throw new RefusalSignal("invalid_grant", {
			detail: "Read-only grants cannot own write paths.",
		});
	}
	if (!grant.readOnly && normalizedPaths.length > 0 && !grant.revoked) {
		const activePeers = tx.all<{ thread_id: string; owned_paths_json: string }>(
			"SELECT thread_id, owned_paths_json FROM delegated_capability_grants WHERE scope=? AND mission_id=? AND thread_id<>? AND revoked=0 AND read_only=0 AND (expires_ms=0 OR expires_ms>?)",
			grant.scope,
			grant.missionId,
			grant.threadId,
			nowMs,
		);
		for (const peer of activePeers) {
			if (excludeThreadIds?.includes(peer.thread_id)) continue;
			const peerPaths = JSON.parse(peer.owned_paths_json) as readonly string[];
			if (pathsOverlap(normalizedPaths, peerPaths)) {
				throw new RefusalSignal("area_conflict", {
					detail: `Owned paths overlap active grant for ${peer.thread_id}.`,
				});
			}
		}
	}
	const normalized: DelegatedCapabilityGrant = {
		...grant,
		ownedPaths: normalizedPaths,
	};
	tx.run(
		`INSERT INTO delegated_capability_grants(
			grant_id, scope, mission_id, thread_id, role_id, stage, read_only,
			owned_paths_json, plan_built, plan_revision, base_branch, worktree_path,
			expires_ms, revoked, created_ms, updated_ms
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(grant_id) DO UPDATE SET
			role_id=excluded.role_id,
			stage=excluded.stage,
			read_only=excluded.read_only,
			owned_paths_json=excluded.owned_paths_json,
			plan_built=excluded.plan_built,
			plan_revision=excluded.plan_revision,
			base_branch=excluded.base_branch,
			worktree_path=excluded.worktree_path,
			expires_ms=excluded.expires_ms,
			revoked=excluded.revoked,
			updated_ms=excluded.updated_ms`,
		normalized.grantId,
		normalized.scope,
		normalized.missionId,
		normalized.threadId,
		normalized.roleId,
		normalized.stage,
		Number(normalized.readOnly),
		canonicalJson(normalized.ownedPaths),
		Number(normalized.planBuilt),
		normalized.planRevision ?? null,
		normalized.baseBranch ?? null,
		normalized.worktreePath ?? null,
		normalized.expiresMs,
		Number(normalized.revoked),
		nowMs,
		nowMs,
	);
	return normalized;
}

export function revokeMissionGrants(
	tx: SqliteSyncTx,
	scope: string,
	missionId: string,
	nowMs: number,
	threadId?: string,
): number {
	if (!hasGrantsTable(tx)) return 0;
	return tx.run(
		"UPDATE delegated_capability_grants SET revoked=1, updated_ms=? WHERE scope=? AND mission_id=? AND (? IS NULL OR thread_id=?) AND revoked=0",
		nowMs,
		scope,
		missionId,
		threadId ?? null,
		threadId ?? null,
	).changes;
}

export function markPlanBuiltForGrants(
	tx: SqliteSyncTx,
	scope: string,
	missionId: string,
	planRevision: number,
	nowMs: number,
): number {
	if (!hasGrantsTable(tx)) return 0;
	return tx.run(
		"UPDATE delegated_capability_grants SET plan_built=1, plan_revision=?, updated_ms=? WHERE scope=? AND mission_id=? AND revoked=0",
		planRevision,
		nowMs,
		scope,
		missionId,
	).changes;
}

interface DelegatedGrantRow {
	readonly grant_id: string;
	readonly scope: string;
	readonly mission_id: string;
	readonly thread_id: string;
	readonly role_id: string;
	readonly stage: string;
	readonly read_only: number;
	readonly owned_paths_json: string;
	readonly plan_built: number;
	readonly plan_revision: number | null;
	readonly base_branch: string | null;
	readonly worktree_path: string | null;
	readonly expires_ms: number;
	readonly revoked: number;
}

export function listDelegatedGrants(
	tx: SqliteReadSyncTx,
	scope: string,
	missionId?: string,
): readonly DelegatedCapabilityGrant[] {
	if (!hasGrantsTable(tx)) return [];
	const rows = missionId
		? tx.all<DelegatedGrantRow>(
				"SELECT * FROM delegated_capability_grants WHERE scope=? AND mission_id=? ORDER BY created_ms, grant_id",
				scope,
				missionId,
			)
		: tx.all<DelegatedGrantRow>(
				"SELECT * FROM delegated_capability_grants WHERE scope=? ORDER BY created_ms, grant_id",
				scope,
			);
	return rows.map((row) =>
		Schema.decodeUnknownSync(DelegatedCapabilityGrantSchema)({
			grantId: row.grant_id,
			scope: row.scope,
			missionId: row.mission_id,
			threadId: row.thread_id,
			roleId: row.role_id,
			stage: row.stage,
			readOnly: row.read_only === 1,
			ownedPaths: JSON.parse(row.owned_paths_json),
			planBuilt: row.plan_built === 1,
			...(row.plan_revision !== null ? { planRevision: row.plan_revision } : {}),
			...(row.base_branch !== null ? { baseBranch: row.base_branch } : {}),
			...(row.worktree_path !== null ? { worktreePath: row.worktree_path } : {}),
			expiresMs: row.expires_ms,
			revoked: row.revoked === 1,
		}),
	);
}

export function assertGrantAllowsOperation(
	tx: SqliteReadSyncTx,
	input: {
		readonly scope: string;
		readonly threadId: string;
		readonly op: string;
		readonly targetPath?: string;
		readonly nowMs: number;
	},
): void {
	if (!hasGrantsTable(tx)) return;
	const rows = tx.all<{
		read_only: number;
		owned_paths_json: string;
		plan_built: number;
	}>(
		"SELECT read_only, owned_paths_json, plan_built FROM delegated_capability_grants WHERE scope=? AND thread_id=? AND revoked=0 AND (expires_ms=0 OR expires_ms>?) ORDER BY updated_ms DESC",
		input.scope,
		input.threadId,
		input.nowMs,
	);
	if (rows.length === 0) return;
	for (const row of rows) {
		if (row.plan_built === 0 && BUILD_OR_DISPATCH_OPERATIONS.has(input.op)) {
			throw new RefusalSignal("invalid_grant", {
				detail: "Thread is bound to an unbuilt plan and remains read-only until Build is clicked.",
			});
		}
		if (row.read_only === 1 && WRITE_OPERATIONS.has(input.op)) {
			throw new RefusalSignal("invalid_grant", {
				detail: `Operation ${input.op} is refused under a readOnly DelegatedCapabilityGrant.`,
			});
		}
		if (input.targetPath !== undefined && WRITE_OPERATIONS.has(input.op)) {
			const owned = JSON.parse(row.owned_paths_json) as readonly string[];
			if (owned.length > 0 && !pathWithinOwned(input.targetPath, owned)) {
				throw new RefusalSignal("out_of_scope", {
					detail: `Path '${input.targetPath}' is outside granted ownedPaths.`,
				});
			}
		}
	}
}

export function resolveGrantWorktreeSpec(grant: DelegatedCapabilityGrant): {
	readonly baseBranch: string;
	readonly worktreePath: string | undefined;
	readonly readOnly: boolean;
	readonly ownedPaths: readonly string[];
} {
	return {
		baseBranch: grant.baseBranch ?? "HEAD",
		worktreePath: grant.worktreePath,
		readOnly: grant.readOnly,
		ownedPaths: grant.ownedPaths,
	};
}

export function enforceDelegatedSpawnGrant(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly missionId: string;
		readonly childThreadId: string;
		readonly parentThreadId?: string | undefined;
		readonly role: "staff" | "leaf" | "reviewer";
		readonly stage?: string | undefined;
		readonly writePaths: readonly string[];
		readonly baseBranch?: string | undefined;
		readonly nowMs: number;
	},
): void {
	const stage = (input.stage ??
		(input.role === "reviewer" ? "review" : "build")) as DelegatedCapabilityGrant["stage"];
	const readOnly = input.role === "reviewer" || stage === "review";
	if (readOnly && input.writePaths.length > 0)
		throw new RefusalSignal("invalid_grant", { detail: "A reviewer cannot own write_paths." });
	issueDelegatedGrant(
		tx,
		{
			grantId: `dg:${input.missionId}:${input.childThreadId}`,
			scope: input.scope,
			missionId: input.missionId,
			threadId: Schema.decodeUnknownSync(ThreadId)(input.childThreadId),
			roleId: input.role === "reviewer" ? "reviewer" : "backend-engineer",
			stage,
			readOnly,
			ownedPaths: readOnly ? [] : input.writePaths,
			planBuilt: true,
			...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
			expiresMs: 0,
			revoked: false,
		},
		input.nowMs,
		input.parentThreadId ? [input.parentThreadId] : undefined,
	);
}

const EMPTY_COORDINATOR_DOC: CoordinatorStateDoc = {
	revision: 0,
	integrationBranch: null,
	pausedResumeOrder: null,
	workers: [],
	openGates: [],
	notes: "",
};

export function readCoordinatorStateDoc(
	tx: SqliteReadSyncTx,
	scope: string,
	threadId: string,
): CoordinatorStateDoc {
	if (
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='coordinator_state_docs'") ===
		undefined
	) {
		return EMPTY_COORDINATOR_DOC;
	}
	const row = tx.get<{ doc_json: string }>(
		"SELECT doc_json FROM coordinator_state_docs WHERE scope=? AND thread_id=?",
		scope,
		threadId,
	);
	if (!row) return EMPTY_COORDINATOR_DOC;
	return Schema.decodeUnknownSync(CoordinatorStateDocSchema)(JSON.parse(row.doc_json));
}

export function upsertCoordinatorStateDoc(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly missionId: string;
		readonly threadId: string;
		readonly expectedRevision: number;
		readonly doc: Omit<CoordinatorStateDoc, "revision">;
		readonly nowMs: number;
	},
): CoordinatorStateDoc {
	ensureCoordinatorStateTable(tx);
	const current = readCoordinatorStateDoc(tx, input.scope, input.threadId);
	if (current.revision !== input.expectedRevision)
		throw new RefusalSignal("stale_revision", {
			detail: `CoordinatorStateDoc revision mismatch: expected ${input.expectedRevision}, found ${current.revision}.`,
		});
	const next: CoordinatorStateDoc = { ...input.doc, revision: input.expectedRevision + 1 };
	const decoded = Schema.decodeUnknownOption(CoordinatorStateDocSchema)(next);
	if (decoded._tag === "None")
		throw new RefusalSignal("invalid_args", {
			detail: "CoordinatorStateDoc exceeds bounds or fails schema validation.",
		});
	tx.run(
		`INSERT INTO coordinator_state_docs(scope, mission_id, thread_id, revision, doc_json, updated_ms)
		 VALUES(?,?,?,?,?,?)
		 ON CONFLICT(scope, thread_id) DO UPDATE SET
			mission_id=excluded.mission_id,
			revision=excluded.revision,
			doc_json=excluded.doc_json,
			updated_ms=excluded.updated_ms`,
		input.scope,
		input.missionId,
		input.threadId,
		decoded.value.revision,
		canonicalJson(decoded.value),
		input.nowMs,
	);
	return decoded.value;
}

export function patchCoordinatorStateDoc(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly missionId: string;
		readonly threadId: string;
		readonly expectedRevision: number;
		readonly patch: Partial<Omit<CoordinatorStateDoc, "revision">>;
		readonly nowMs: number;
	},
): CoordinatorStateDoc {
	const current = readCoordinatorStateDoc(tx, input.scope, input.threadId);
	const { revision: _rev, ...rest } = current;
	return upsertCoordinatorStateDoc(tx, {
		scope: input.scope,
		missionId: input.missionId,
		threadId: input.threadId,
		expectedRevision: input.expectedRevision,
		doc: { ...rest, ...input.patch },
		nowMs: input.nowMs,
	});
}
