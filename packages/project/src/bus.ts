import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type { SqlValue } from "@hudson/shared/sql";
import type { StoreError } from "@hudson/store/errors";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	explainQueryPlan,
	type ProjectStorageError,
	type QueryPlanRow,
	runSyncSavepointOutcome,
} from "./storage.ts";
import { nextAskAt } from "./work-asks.ts";

const PROJECT_EFFECT_KINDS = [
	"thread_create",
	"budget_edit",
	"deliver",
	"signal",
	"wake_set",
	"wake_clear",
	"grant_issue",
	"grant_revoke",
	"subscription_set",
	"notify_owner",
	"registry_update",
] as const;

type ProjectEffectKind = (typeof PROJECT_EFFECT_KINDS)[number];

const PROJECT_OUTBOX_STATES = ["pending", "dispatched", "confirmed", "unknown", "failed"] as const;

type ProjectOutboxState = (typeof PROJECT_OUTBOX_STATES)[number];

export function outboxKey(
	target: string,
	kind: ProjectEffectKind,
	requestId: string,
	slot: string,
): string {
	return derivedKey("hudson/outbox/v1", target, kind, requestId, slot);
}

interface EnqueueProjectEffectInput {
	readonly target: string;
	readonly kind: ProjectEffectKind;
	readonly requestId: string;
	readonly slot: string;
	readonly payload: unknown;
	readonly opSeq: number;
	readonly nowMs: number;
	readonly ownerInstruction?: boolean;
	readonly batchId?: string;
}

function extractPayloadField(payload: unknown, field: "sourceId" | "kind"): string | null {
	if (typeof payload !== "object" || payload === null) return null;
	const value = (payload as Record<string, unknown>)[field];
	return typeof value === "string" ? value : null;
}

export function enqueueProjectEffectSync(
	tx: SqliteSyncTx,
	input: EnqueueProjectEffectInput,
): string {
	if (!input.target || !input.requestId || !input.slot) {
		throw new RefusalSignal("invalid_args", { detail: "Missing project effect identity fields." });
	}
	const id =
		input.kind === "deliver" && input.batchId !== undefined
			? input.batchId
			: outboxKey(input.target, input.kind, input.requestId, input.slot);
	const serialized = canonicalJson(input.payload);
	const instruction = input.ownerInstruction === true ? 1 : 0;
	const sourceId = extractPayloadField(input.payload, "sourceId");
	const payloadKind = extractPayloadField(input.payload, "kind");
	const inserted = tx.get<{ readonly id: string }>(
		`INSERT INTO outbox(
			id, kind, target, payload, op_seq, state, attempts, observations,
			lease_until, next_attempt_at, version, owner_instruction,
			source_id, payload_kind, created_at, updated_at
		) VALUES(?, ?, ?, ?, ?, 'pending', 0, 0, 0, ?, 1, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING RETURNING id`,
		id,
		input.kind,
		input.target,
		serialized,
		input.opSeq,
		input.nowMs,
		instruction,
		sourceId,
		payloadKind,
		input.nowMs,
		input.nowMs,
	);
	if (!inserted) {
		const existing = tx.get<{
			readonly kind: string;
			readonly target: string;
			readonly payload: string;
			readonly owner_instruction: number;
		}>("SELECT kind, target, payload, owner_instruction FROM outbox WHERE id = ?", id);
		if (
			!existing ||
			existing.kind !== input.kind ||
			existing.target !== input.target ||
			existing.payload !== serialized ||
			existing.owner_instruction !== instruction
		) {
			throw new RefusalSignal("idempotency_conflict", {
				detail: `Conflicting outbox effect for key ${id}.`,
			});
		}
	}
	return id;
}

interface ProjectEffectSelectionScope {
	readonly kinds?: readonly ProjectEffectKind[];
	readonly target?: string;
	readonly includeStates?: readonly ("pending" | "dispatched" | "unknown")[];
}

interface ProjectEffectSelectionQuery {
	readonly sql: string;
	readonly bindings: readonly SqlValue[];
}

function projectEffectSelection(
	nowMs: number,
	limit: number,
	scope: ProjectEffectSelectionScope = {},
): ProjectEffectSelectionQuery {
	// invariant(AD-26/Outbox): only select 'pending' rows by default; 'unknown' rows require explicit reconciliation yet still block FIFO successors.
	const states = scope.includeStates ?? (["pending"] as const);
	const statePlaceholders = states.map(() => "?").join(", ");
	const clauses: string[] = [
		`o.state IN (${statePlaceholders})`,
		"o.next_attempt_at <= ?",
		"o.lease_until <= ?",
		`NOT EXISTS (
			SELECT 1 FROM outbox p
			WHERE p.target = o.target
				AND p.state IN ('pending', 'dispatched', 'unknown')
				AND (p.op_seq < o.op_seq OR (p.op_seq = o.op_seq AND p.rowid < o.rowid))
				AND (o.target <> 'events.setup' OR p.source_id IS o.source_id)
				AND (o.target <> 'owner' OR p.payload_kind IS o.payload_kind)
		)`,
	];
	const bindings: SqlValue[] = [...states, nowMs, nowMs];

	if (scope.target !== undefined) {
		clauses.push("o.target = ?");
		bindings.push(scope.target);
	}
	if (
		scope.kinds !== undefined &&
		scope.kinds.length > 0 &&
		scope.kinds.length < PROJECT_EFFECT_KINDS.length
	) {
		const kindPlaceholders = scope.kinds.map(() => "?").join(", ");
		clauses.push(`o.kind IN (${kindPlaceholders})`);
		for (const kind of scope.kinds) bindings.push(kind);
	}
	bindings.push(limit);

	const sql = `SELECT o.id, o.kind, o.target, o.payload, o.op_seq, o.state, o.attempts, o.observations, o.lease_until, o.next_attempt_at, o.version, o.owner_instruction, o.receipt, o.created_at, o.updated_at
		FROM outbox o
		WHERE ${clauses.join(" AND ")}
		ORDER BY o.op_seq, o.rowid
		LIMIT ?`;
	return { sql, bindings };
}

interface OutboxEffectRow {
	readonly id: string;
	readonly kind: ProjectEffectKind;
	readonly target: string;
	readonly payload: string;
	readonly op_seq: number;
	readonly state: ProjectOutboxState;
	readonly attempts: number;
	readonly observations: number;
	readonly lease_until: number;
	readonly next_attempt_at: number;
	readonly version: number;
	readonly owner_instruction: number;
	readonly receipt: string | null;
	readonly created_at: number;
	readonly updated_at: number;
}

export function selectDueProjectEffects(
	conn: SqliteConnection,
	nowMs: number,
	limit: number,
	scope: ProjectEffectSelectionScope = {},
): Effect.Effect<readonly OutboxEffectRow[], StoreError> {
	const query = projectEffectSelection(nowMs, limit, scope);
	return conn.readQueryOnly((tx) => tx.all<OutboxEffectRow>(query.sql, ...query.bindings));
}

export function explainProjectEffectSelection(
	conn: SqliteConnection,
	nowMs: number,
	limit: number,
	scope: ProjectEffectSelectionScope = {},
): Effect.Effect<readonly QueryPlanRow[], ProjectStorageError> {
	const query = projectEffectSelection(nowMs, limit, scope);
	return explainQueryPlan(conn, query.sql, query.bindings);
}

export function transitionOutboxEffect(
	conn: SqliteConnection,
	id: string,
	expectedVersion: number,
	nextState: ProjectOutboxState,
	options: {
		readonly nowMs: number;
		readonly leaseUntil?: number;
		readonly nextAttemptAt?: number;
		readonly receiptJson?: string;
		readonly incrementAttempts?: boolean;
		readonly incrementObservations?: boolean;
	},
): Effect.Effect<boolean, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "outbox_transition", (tx) => {
		assertProjectHomeWritableSync(tx);
		const res = tx.run(
			`UPDATE outbox
			 SET state = ?,
				 attempts = attempts + ?,
				 observations = observations + ?,
				 lease_until = COALESCE(?, lease_until),
				 next_attempt_at = COALESCE(?, next_attempt_at),
				 receipt = COALESCE(?, receipt),
				 version = version + 1,
				 updated_at = ?
			 WHERE id = ? AND version = ?`,
			nextState,
			options.incrementAttempts === true ? 1 : 0,
			options.incrementObservations === true ? 1 : 0,
			options.leaseUntil ?? null,
			options.nextAttemptAt ?? null,
			options.receiptJson ?? null,
			options.nowMs,
			id,
			expectedVersion,
		);
		return res.changes > 0;
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function reconcileUnknownEffect(
	conn: SqliteConnection,
	id: string,
	recipientReceipt:
		| { readonly kind: "confirmed"; readonly receiptJson: string }
		| { readonly kind: "absent" }
		| { readonly kind: "failed"; readonly reason: string },
	nowMs: number,
): Effect.Effect<ProjectOutboxState, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "outbox_reconcile", (tx) => {
		assertProjectHomeWritableSync(tx);
		const row = tx.get<OutboxEffectRow>("SELECT * FROM outbox WHERE id = ?", id);
		if (!row) return "failed";
		if (row.state !== "unknown") return row.state;
		if (recipientReceipt.kind === "confirmed") {
			tx.run(
				"UPDATE outbox SET state = 'confirmed', receipt = ?, observations = observations + 1, version = version + 1, updated_at = ? WHERE id = ?",
				recipientReceipt.receiptJson,
				nowMs,
				id,
			);
			return "confirmed";
		}
		if (recipientReceipt.kind === "failed") {
			tx.run(
				"UPDATE outbox SET state = 'failed', receipt = ?, observations = observations + 1, version = version + 1, updated_at = ? WHERE id = ?",
				canonicalJson({ reason: recipientReceipt.reason }),
				nowMs,
				id,
			);
			return "failed";
		}
		tx.run(
			"UPDATE outbox SET state = 'pending', next_attempt_at = ?, lease_until = 0, observations = observations + 1, version = version + 1, updated_at = ? WHERE id = ?",
			nowMs,
			nowMs,
			id,
		);
		return "pending";
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export const WorkDelivery = Schema.Struct({
	key: Schema.NonEmptyString,
	threadId: Schema.NonEmptyString,
	hostId: Schema.NonEmptyString,
	workItemId: Schema.NonEmptyString,
	revision: Schema.Int,
	text: Schema.NonEmptyString,
});
export type WorkDelivery = typeof WorkDelivery.Type;

export interface DirectoryUpdate {
	readonly projectId: string;
	readonly accountId: string;
	readonly name: string;
	readonly goal: string;
	readonly status: "active" | "paused" | "archived" | "deleted";
	readonly homeHostId: string;
	readonly homeEpoch: number;
	readonly sourceSeq: number;
}

const WORK_ASSIGN_ROWS = `outbox.kind = 'deliver' AND outbox.payload_kind = 'work_assign' AND outbox.state IN ('pending', 'dispatched')`;
const DUE = "outbox.next_attempt_at <= ? AND outbox.lease_until <= ?";
const isProjectHome = (tx: SqliteReadSyncTx) =>
	tx.get("SELECT 1 FROM schema_meta WHERE key='schema_kind' AND value='project'") !== undefined;

function leaseSync(tx: SqliteSyncTx, keys: readonly string[], now: number): void {
	for (const key of keys)
		tx.run(
			"UPDATE outbox SET state = 'dispatched', lease_until = ?, attempts = attempts + 1, version = version + 1, updated_at = ? WHERE id = ?",
			now + 30_000,
			now,
			key,
		);
}

function settleLeased(db: SqliteConnection, keys: readonly string[], receipt: string | null) {
	return Effect.gen(function* () {
		const end = yield* Clock.currentTimeMillis;
		yield* db.writeImmediate((tx) => {
			for (const key of keys)
				if (receipt === null)
					tx.run(
						"UPDATE outbox SET state = 'pending', lease_until = 0, next_attempt_at = ? + min(60000, 1000 * (1 << min(attempts, 6))), version = version + 1, updated_at = ? WHERE id = ? AND state = 'dispatched'",
						end,
						end,
						key,
					);
				else
					tx.run(
						"UPDATE outbox SET state = 'confirmed', lease_until = 0, receipt = ?, version = version + 1, updated_at = ? WHERE id = ? AND state = 'dispatched'",
						receipt,
						end,
						key,
					);
		});
	});
}

export function withOutboxDue(tx: SqliteReadSyncTx, now: number, others: number | null) {
	const asks = nextAskAt(tx, now);
	const due = asks !== null && (others === null || asks < others) ? asks : others;
	if (!isProjectHome(tx)) return due;
	const next = tx.get<{ readonly at: number | null }>(
		"SELECT MIN(max(next_attempt_at, lease_until)) AS at FROM outbox WHERE state IN ('pending', 'dispatched') AND max(next_attempt_at, lease_until) > ?",
		now,
	)?.at;
	return typeof next === "number" && (due === null || next < due) ? next : due;
}

// invariant(AD-26/Outbox): a work assignment is leased before it is sent, confirmed only on the staff host's receipt, and retried with backoff; a resend after a lost reply is safe because the staff host admits it idempotently by outbox key.
export function drainWorkAssignments<E>(
	db: SqliteConnection,
	send: (delivery: WorkDelivery) => Effect.Effect<boolean, E>,
	destination: string,
) {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const rows = yield* db.writeImmediate((tx) => {
			if (
				!isProjectHome(tx) ||
				tx.get<{ status: string }>("SELECT status FROM project_meta")?.status !== "active"
			)
				return [];
			tx.run(
				`UPDATE outbox SET state = 'confirmed', receipt = '{"via":"mission"}', version = version + 1, updated_at = ?
				 WHERE ${WORK_ASSIGN_ROWS} AND EXISTS(SELECT 1 FROM mission_work_items m WHERE m.work = json_extract(outbox.payload, '$.workItemId'))`,
				now,
			);
			tx.run(
				`UPDATE outbox SET state = 'failed', receipt = '{"reason":"superseded"}', version = version + 1, updated_at = ?
				 WHERE ${WORK_ASSIGN_ROWS} AND NOT EXISTS(SELECT 1 FROM work_items w WHERE w.id = json_extract(outbox.payload, '$.workItemId')
				   AND w.assignee_seat_id = json_extract(outbox.payload, '$.seatId') AND w.revision = json_extract(outbox.payload, '$.revision') AND w.status = 'in_progress')`,
				now,
			);
			const due = tx.all<WorkDelivery & { readonly title: string }>(
				`SELECT outbox.id AS key, s.thread_id AS threadId, s.host_id AS hostId, w.id AS workItemId, w.revision, w.title
				 FROM outbox JOIN work_items w ON w.id = json_extract(outbox.payload, '$.workItemId') JOIN staff_seats s ON s.id = w.assignee_seat_id
				 WHERE ${WORK_ASSIGN_ROWS} AND ${DUE} AND s.state = 'active' AND s.thread_id IS NOT NULL AND s.host_id = ?
				 ORDER BY outbox.op_seq, outbox.rowid LIMIT 16`,
				now,
				now,
				destination,
			);
			leaseSync(
				tx,
				due.map((row) => row.key),
				now,
			);
			return due;
		});
		yield* Effect.forEach(
			rows,
			({ title, ...row }) =>
				send({
					...row,
					text: `Assignment: ${title}. Read work item ${row.workItemId}, brief revision ${row.revision}. New assignment.`,
				}).pipe(
					Effect.orElseSucceed(() => false),
					Effect.flatMap((delivered) =>
						settleLeased(
							db,
							[row.key],
							delivered ? canonicalJson({ hostId: row.hostId, threadId: row.threadId }) : null,
						),
					),
				),
			{ concurrency: 4 },
		);
	});
}

// invariant(AD-26/Outbox): lifecycle changes reach the account directory as one snapshot of the project's own record, leased, confirmed on the account Home's receipt and retried with backoff (capped at a minute, and woken when due); the directory ignores a snapshot older than the one it holds, so a resend is safe. Only an account Home on the same host receives it, as in the original registry drain; elsewhere the rows wait.
export function drainRegistryUpdates<E>(
	db: SqliteConnection,
	send: (update: DirectoryUpdate) => Effect.Effect<boolean, E>,
) {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const leased = yield* db.writeImmediate((tx) => {
			if (!isProjectHome(tx)) return null;
			const update = tx.get<DirectoryUpdate>(
				"SELECT id AS projectId, account_id AS accountId, name, goal, status, home_host_id AS homeHostId, home_epoch AS homeEpoch, op_seq AS sourceSeq FROM project_meta WHERE status IN ('active', 'paused', 'archived', 'deleted')",
			);
			const keys = tx
				.all<{ readonly id: string }>(
					`SELECT id FROM outbox WHERE kind = 'registry_update' AND state IN ('pending', 'dispatched') AND ${DUE}`,
					now,
					now,
				)
				.map((row) => row.id);
			if (!update || keys.length === 0) return null;
			leaseSync(tx, keys, now);
			return { update, keys };
		});
		if (!leased) return;
		const { update, keys } = leased;
		const applied = yield* send(update).pipe(Effect.orElseSucceed(() => false));
		yield* settleLeased(
			db,
			keys,
			applied ? canonicalJson({ accountId: update.accountId, sourceSeq: update.sourceSeq }) : null,
		);
	});
}

const MAX_BOARD_POST_CHARS = 16_000;

export function createBoardThreadSync(
	tx: SqliteSyncTx,
	input: {
		readonly id: string;
		readonly title: string;
		readonly authorId: string;
		readonly audience: readonly string[];
		readonly nowMs: number;
	},
): void {
	tx.run(
		`INSERT INTO board_threads(id, title, author_id, status, audience_json, version, created_at, updated_at)
		 VALUES(?, ?, ?, 'open', ?, 1, ?, ?)`,
		input.id,
		input.title,
		input.authorId,
		canonicalJson(input.audience),
		input.nowMs,
		input.nowMs,
	);
}

function intersectBoardAudience(
	threadAudience: readonly string[],
	postAudience?: readonly string[],
): readonly string[] {
	if (postAudience === undefined || postAudience.length === 0 || postAudience.includes("*")) {
		return [...threadAudience];
	}
	if (threadAudience.includes("*")) {
		return [...postAudience];
	}
	const threadSet = new Set(threadAudience);
	const intersected = postAudience.filter((a) => threadSet.has(a));
	return intersected.length > 0 ? intersected : ["owner"];
}

export function postToBoardSync(
	tx: SqliteSyncTx,
	input: {
		readonly id: string;
		readonly threadId: string;
		readonly authorId: string;
		readonly body: string;
		readonly attribution: Record<string, unknown>;
		readonly audience?: readonly string[];
		readonly nowMs: number;
	},
): readonly string[] {
	if (input.body.length > MAX_BOARD_POST_CHARS) {
		throw new RefusalSignal("post_too_long", {
			detail: `Board post length ${input.body.length} exceeds ${MAX_BOARD_POST_CHARS}.`,
		});
	}
	const thread = tx.get<{ readonly id: string; readonly audience_json: string }>(
		"SELECT id, audience_json FROM board_threads WHERE id = ?",
		input.threadId,
	);
	if (!thread) {
		throw new RefusalSignal("unknown_board_thread", {
			detail: `Board thread ${input.threadId} does not exist.`,
		});
	}
	const threadAudience = JSON.parse(thread.audience_json) as readonly string[];
	const effectiveAudience = intersectBoardAudience(threadAudience, input.audience);
	tx.run(
		`INSERT INTO board_posts(id, thread_id, author_id, body, attribution_json, audience_json, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?)`,
		input.id,
		input.threadId,
		input.authorId,
		input.body,
		canonicalJson(input.attribution),
		canonicalJson(effectiveAudience),
		input.nowMs,
	);
	tx.run(
		"UPDATE board_threads SET version = version + 1, updated_at = ? WHERE id = ?",
		input.nowMs,
		input.threadId,
	);
	return effectiveAudience;
}

export function subscribeBoardThreadSync(
	tx: SqliteSyncTx,
	threadId: string,
	seatId: string,
	nowMs: number,
): void {
	const thread = tx.get<{ readonly id: string }>(
		"SELECT id FROM board_threads WHERE id = ?",
		threadId,
	);
	if (!thread) {
		throw new RefusalSignal("unknown_board_thread");
	}
	tx.run(
		"INSERT OR IGNORE INTO board_subscriptions(thread_id, seat_id, created_at) VALUES(?, ?, ?)",
		threadId,
		seatId,
		nowMs,
	);
}
