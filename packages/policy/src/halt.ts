import type { Database } from "bun:sqlite";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { CommandId } from "@hudson/protocol/ids";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { Cap, PolicyRule } from "./types.ts";

const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_ABORT_TASK_TIMEOUT_MS = 5_000;
const DEFAULT_UNDO_WINDOW_MS = 24 * 60 * 60 * 1_000;

type HaltScope = "thread" | "agent" | "host";
type HaltExtendedScope = HaltScope | "parked";

export interface HaltTarget {
	readonly scope: HaltScope;
	readonly target: string;
}

type ResumeTarget = HaltTarget | { readonly scope: "parked"; readonly target: string };

export type HaltCommand =
	| { readonly kind: "stop"; readonly thread: string }
	| { readonly kind: "pause"; readonly target: HaltTarget; readonly reason?: string }
	| { readonly kind: "resume"; readonly target: ResumeTarget };

export interface HaltPrincipal {
	readonly kind: "owner_device" | "owner_channel" | "manager";
	readonly id: string;
}

interface HaltMember {
	readonly scope: "thread" | "agent" | "parked";
	readonly target: string;
	readonly runId?: string;
}

export interface HaltPlan {
	readonly runId?: string;
	readonly members: readonly HaltMember[];
}

export interface HaltChange {
	readonly actor: HaltPrincipal;
	readonly kind: "stop" | "pause" | "resume";
	readonly scope: HaltExtendedScope;
	readonly target: string;
	readonly runId?: string;
	readonly reason: "user" | "host_paused";
	readonly cascadeOf?: string;
}

interface HaltReceipt {
	readonly applied: boolean;
	readonly rev: number;
	readonly runId?: string;
	readonly duplicate?: boolean;
}

class HaltError extends Schema.TaggedError<HaltError>()("HaltError", {
	code: Schema.Literals([
		"invalid_target",
		"unauthorised",
		"manager_scope_denied",
		"idempotency_conflict",
		"invalid_signature",
		"stale_epoch",
		"no_acknowledged_stop",
		"undo_window_expired",
		"undo_not_available",
		"delivery_failed",
		"storage_error",
		"aborted",
	]),
	message: Schema.String,
}) {}

interface PolicyAuditRecord {
	readonly kind: "cap" | "rule" | "halt" | "resume";
	readonly at: string;
	readonly thread?: string;
	readonly agent?: string;
	readonly agentKind?: string;
	readonly project?: string;
	readonly run?: string;
	readonly entry?: string;
	readonly rule?: string;
	readonly reason?: string;
	readonly outcome?:
		| "done"
		| "failed"
		| "unknown"
		| "denied_by_rule"
		| "asked"
		| "approved"
		| "declined";
	readonly by?: { readonly kind: "owner_device" | "owner_channel" | "agent"; readonly id: string };
	readonly cause?: { readonly originClass: string; readonly originPrincipal?: string };
}

interface PolicyAuditEntry {
	readonly seq: number;
	readonly requestId: string;
	readonly prevHash: string;
	readonly entryHash: string;
	readonly record: PolicyAuditRecord;
	readonly published: boolean;
}

export interface StopAuditRecord {
	readonly seq: number;
	readonly thread?: string;
	readonly conversation?: string;
	readonly run?: string;
	readonly entry?: string;
	readonly kind: string;
	readonly outcome?: string;
	readonly effectKey?: string;
	readonly action?: {
		readonly class?: string;
		readonly reversible?: string;
		readonly tool: string;
		readonly preview: string;
	};
}

interface StopUndo {
	readonly label: string;
	readonly recordId: string;
}

export interface StoppedEffect {
	readonly effectKey?: string;
	readonly seq: number;
	readonly entry?: string;
	readonly tool: string;
	readonly preview: string;
	readonly outcome: "done" | "unknown";
	readonly undo?: StopUndo;
}

interface StopEffectBinding {
	readonly thread: string;
	readonly run: string;
	readonly entry: string;
	readonly effectKey: string;
	readonly recordId: string;
}

interface StoppableRun {
	readonly task: number | string;
	readonly parked: readonly (number | string)[];
	readonly commands: readonly CommandId[];
	readonly abortTask: (id: number | string) => Effect.Effect<void, unknown>;
}

interface HaltControlRuntime {
	readonly run?: (change: HaltChange) => Effect.Effect<Option.Option<StoppableRun>, unknown>;
	readonly stopGroup?: (
		id: CommandId,
		cause: "stop" | "host_stop",
		graceMs: number,
	) => Effect.Effect<void, unknown>;
	readonly suspension?: (
		scope: HaltExtendedScope,
		target: string,
		reason: "user" | "host_paused",
		set: boolean,
		requestId: string,
	) => Effect.Effect<void, unknown>;
	readonly haltHost?: (requestId: string) => Effect.Effect<void, unknown>;
	readonly abortTimeoutMs?: number;
}

function exitFailureMessage(exit: Exit.Exit<unknown, unknown>): string {
	if (Exit.isSuccess(exit)) return "";
	return Cause.pretty(exit.cause);
}

export function makeHaltDeliverer(
	runtime: HaltControlRuntime,
	graceMs = DEFAULT_STOP_GRACE_MS,
): (change: HaltChange, requestId: string) => Effect.Effect<void, HaltError> {
	const abortTimeoutMs = runtime.abortTimeoutMs ?? Math.max(graceMs, DEFAULT_ABORT_TASK_TIMEOUT_MS);
	return (change, requestId) =>
		Effect.gen(function* () {
			if (change.kind !== "stop") {
				const suspension = runtime.suspension;
				if (suspension === undefined) {
					return yield* new HaltError({
						code: "delivery_failed",
						message: "Missing suspension runtime port for halt delivery.",
					});
				}
				yield* Effect.suspend(() =>
					suspension(
						change.scope,
						change.target,
						change.reason,
						change.kind === "pause",
						requestId,
					),
				).pipe(
					Effect.mapError(
						(error) =>
							new HaltError({
								code: "delivery_failed",
								message: error instanceof Error ? error.message : String(error),
							}),
					),
				);
				if (change.scope === "host" && change.kind === "pause") {
					const haltHost = runtime.haltHost;
					if (haltHost === undefined) {
						return yield* new HaltError({
							code: "delivery_failed",
							message: "Missing haltHost runtime port for host pause delivery.",
						});
					}
					yield* Effect.suspend(() => haltHost(requestId)).pipe(
						Effect.mapError(
							(error) =>
								new HaltError({
									code: "delivery_failed",
									message: error instanceof Error ? error.message : String(error),
								}),
						),
					);
				}
				return;
			}
			if (change.cascadeOf !== undefined) {
				const suspension = runtime.suspension;
				if (suspension === undefined) {
					return yield* new HaltError({
						code: "delivery_failed",
						message: "Missing suspension runtime port for cascaded stop delivery.",
					});
				}
				yield* Effect.suspend(() =>
					suspension(change.scope, change.target, change.reason, true, requestId),
				).pipe(
					Effect.mapError(
						(error) =>
							new HaltError({
								code: "delivery_failed",
								message: error instanceof Error ? error.message : String(error),
							}),
					),
				);
			}
			if (change.runId === undefined) return;
			const runPort = runtime.run;
			if (runPort === undefined) {
				return yield* new HaltError({
					code: "delivery_failed",
					message: "Missing run runtime port for stop delivery.",
				});
			}
			const runOpt = yield* Effect.suspend(() => runPort(change)).pipe(
				Effect.mapError(
					(error) =>
						new HaltError({
							code: "delivery_failed",
							message: error instanceof Error ? error.message : String(error),
						}),
				),
			);
			if (Option.isNone(runOpt)) return;
			const activeRun = runOpt.value;
			const taskIds = [...new Set([activeRun.task, ...activeRun.parked])];
			const commandIds = [...new Set(activeRun.commands)];
			const failures: string[] = [];

			// invariant(UJ-23): abortTask and stopGroup run concurrently with isolated exits and timeouts so a defect or hang in one task never prevents stopping process groups
			const abortAll = Effect.forEach(
				taskIds,
				(id) =>
					Effect.exit(
						Effect.suspend(() => activeRun.abortTask(id)).pipe(
							Effect.timeoutOption(Duration.millis(abortTimeoutMs)),
						),
					).pipe(
						Effect.tap((exit) =>
							Effect.sync(() => {
								if (Exit.isFailure(exit)) {
									failures.push(`abortTask(${String(id)}): ${exitFailureMessage(exit)}`);
									return;
								}
								if (Option.isNone(exit.value)) {
									failures.push(`abortTask(${String(id)}): timed out after ${abortTimeoutMs}ms`);
								}
							}),
						),
					),
				{ concurrency: "unbounded" },
			);

			const stopGroupPort = runtime.stopGroup;
			const stopAll =
				commandIds.length === 0
					? Effect.void
					: stopGroupPort === undefined
						? Effect.sync(() => {
								failures.push("Missing stopGroup runtime port for stop delivery.");
							})
						: Effect.forEach(
								commandIds,
								(id) =>
									Effect.exit(
										Effect.suspend(() => stopGroupPort(id, "stop", graceMs)).pipe(
											Effect.timeoutOption(Duration.millis(graceMs + abortTimeoutMs)),
										),
									).pipe(
										Effect.tap((exit) =>
											Effect.sync(() => {
												if (Exit.isFailure(exit)) {
													failures.push(`stopGroup(${id}): ${exitFailureMessage(exit)}`);
													return;
												}
												if (Option.isNone(exit.value)) {
													failures.push(`stopGroup(${id}): timed out`);
												}
											}),
										),
									),
								{ concurrency: "unbounded" },
							);

			yield* Effect.all([abortAll, stopAll], { concurrency: "unbounded" });

			if (failures.length > 0) {
				return yield* new HaltError({
					code: "delivery_failed",
					message: `Failed to finish stopping run: ${failures.join("; ")}`,
				});
			}
		});
}

type SspStopMethod =
	| "control.stop"
	| "control.pause"
	| "control.resume"
	| "control.halt"
	| "control.undo";

export function mapSspStopCommand(
	method: Exclude<SspStopMethod, "control.undo">,
	params: {
		readonly scope?: string;
		readonly target?: string;
		readonly threadId?: string;
		readonly set?: boolean;
		readonly reason?: string;
	},
): HaltCommand {
	if (method === "control.stop" && params.threadId) {
		return { kind: "stop", thread: params.threadId };
	}
	if (method === "control.halt" && params.scope === "host") {
		return {
			kind: params.set ? "pause" : "resume",
			target: { scope: "host", target: "*" },
		};
	}
	if (method === "control.resume" && params.scope === "parked" && params.target) {
		return { kind: "resume", target: { scope: "parked", target: params.target } };
	}
	if (
		(method === "control.pause" || method === "control.resume") &&
		(params.scope === "thread" || params.scope === "agent" || params.scope === "staff") &&
		params.target
	) {
		return {
			kind: method === "control.pause" ? "pause" : "resume",
			target: {
				scope: params.scope === "staff" ? "agent" : params.scope,
				target: params.target,
			},
			...(params.reason !== undefined ? { reason: params.reason } : {}),
		};
	}
	throw new HaltError({
		code: "invalid_target",
		message: `Unsupported host control scope for ${method}`,
	});
}

const STOP_RELEVANT_CLASSES = new Set(["C1", "C2", "D", "E", "F"]);

export function collectStoppedEffects(params: {
	readonly thread: string;
	readonly run: string;
	readonly records: readonly StopAuditRecord[];
	readonly resolveSettlement?: (
		thread: string,
		effectKey: string,
	) => Effect.Effect<Option.Option<{ readonly state: "done" | "failed" | "unknown" }>, HaltError>;
	readonly lookupUndo?: (row: StopAuditRecord) => Effect.Effect<Option.Option<StopUndo>, HaltError>;
}): Effect.Effect<readonly StoppedEffect[], HaltError> {
	return Effect.gen(function* () {
		const rows = new Map<string, StoppedEffect>();
		for (const row of params.records) {
			if (
				row.thread !== params.thread ||
				row.run !== params.run ||
				row.kind !== "action" ||
				!row.action?.class ||
				!STOP_RELEVANT_CLASSES.has(row.action.class)
			) {
				continue;
			}
			const identity = row.effectKey ?? row.entry ?? String(row.seq);
			let outcome = row.outcome;
			if (
				outcome === "unknown" &&
				row.effectKey !== undefined &&
				params.resolveSettlement !== undefined
			) {
				const settled = yield* params.resolveSettlement(params.thread, row.effectKey);
				if (Option.isSome(settled)) outcome = settled.value.state;
			}
			if (outcome === "failed") {
				rows.delete(identity);
				continue;
			}
			if (outcome !== "done" && outcome !== "unknown") continue;
			const undoOpt =
				outcome === "done" && params.lookupUndo !== undefined
					? yield* params.lookupUndo({ ...row, outcome })
					: Option.none<StopUndo>();
			rows.set(identity, {
				...(row.effectKey !== undefined ? { effectKey: row.effectKey } : {}),
				seq: row.seq,
				...(row.entry !== undefined ? { entry: row.entry } : {}),
				tool: row.action.tool,
				preview: row.action.preview,
				outcome,
				...(Option.isSome(undoOpt) ? { undo: undoOpt.value } : {}),
			});
		}
		return [...rows.values()].sort((a, b) => a.seq - b.seq);
	});
}

const HALT_SQL_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS policy_halts (
	scope TEXT NOT NULL,
	target TEXT NOT NULL,
	set_by TEXT NOT NULL,
	set_at TEXT NOT NULL,
	reason TEXT,
	cascade_of TEXT,
	PRIMARY KEY (scope, target)
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halted_calls (
	target TEXT PRIMARY KEY NOT NULL,
	set_by TEXT NOT NULL,
	set_at TEXT NOT NULL,
	reason TEXT,
	cascade_of TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_cascades (
	cascade_of TEXT NOT NULL,
	scope TEXT NOT NULL,
	target TEXT NOT NULL,
	set_by TEXT NOT NULL,
	set_at TEXT NOT NULL,
	reason TEXT,
	PRIMARY KEY (cascade_of, scope, target)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_halt_cascades_target
	ON policy_halt_cascades (scope, target);

CREATE TABLE IF NOT EXISTS policy_halt_requests (
	request_id TEXT PRIMARY KEY NOT NULL,
	digest TEXT NOT NULL,
	result_json TEXT NOT NULL,
	created_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_deliveries (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL UNIQUE,
	body TEXT NOT NULL,
	rev INTEGER NOT NULL,
	delivered INTEGER NOT NULL DEFAULT 0,
	delivered_ms INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_audit (
	seq INTEGER PRIMARY KEY NOT NULL,
	request_id TEXT NOT NULL UNIQUE,
	prev_hash TEXT NOT NULL,
	entry_hash TEXT NOT NULL,
	record_json TEXT NOT NULL,
	published INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_audit_head (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	seq INTEGER NOT NULL,
	head_hash TEXT NOT NULL,
	row_count INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_undo_requests (
	request_id TEXT PRIMARY KEY NOT NULL,
	digest TEXT NOT NULL,
	created_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_undo_effects (
	thread TEXT NOT NULL,
	run TEXT NOT NULL,
	record_id TEXT NOT NULL,
	entry TEXT NOT NULL,
	effect_key TEXT,
	dispatch_id TEXT NOT NULL UNIQUE,
	delivered INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (thread, run, record_id)
) STRICT;

CREATE TABLE IF NOT EXISTS policy_halt_revision (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	rev INTEGER NOT NULL,
	updated_at TEXT NOT NULL
) STRICT;
`;

export function ensureHaltSchema(db: Database): void {
	db.exec(HALT_SQL_SCHEMA_V1);
}

const ZERO_CHAIN_HASH = "0".repeat(64);

function computeAuditEntryHash(
	seq: number,
	prevHash: string,
	requestId: string,
	recordJson: string,
): string {
	return sha256Hex(canonicalBytes({ seq, prevHash, requestId, recordJson }));
}

function appendHaltAuditInTxSync(
	db: Database,
	requestId: string,
	record: PolicyAuditRecord,
): PolicyAuditEntry {
	const recordJson = canonicalJson(record);
	const existing = db
		.query<
			{
				seq: number;
				request_id: string;
				prev_hash: string;
				entry_hash: string;
				record_json: string;
				published: number;
			},
			[string]
		>(
			"SELECT seq, request_id, prev_hash, entry_hash, record_json, published FROM policy_halt_audit WHERE request_id = ?",
		)
		.get(requestId);
	if (existing) {
		if (existing.record_json !== recordJson) {
			throw new HaltError({
				code: "idempotency_conflict",
				message: "Audit requestId already used with a different record.",
			});
		}
		return {
			seq: existing.seq,
			requestId: existing.request_id,
			prevHash: existing.prev_hash,
			entryHash: existing.entry_hash,
			record: JSON.parse(existing.record_json) as PolicyAuditRecord,
			published: existing.published === 1,
		};
	}
	const head = db
		.query<{ seq: number; head_hash: string; row_count: number }, []>(
			"SELECT seq, head_hash, row_count FROM policy_halt_audit_head WHERE id = 1",
		)
		.get();
	const prevSeq = head?.seq ?? 0;
	const prevHash = head?.head_hash ?? ZERO_CHAIN_HASH;
	const prevCount = head?.row_count ?? 0;
	const nextSeq = prevSeq + 1;
	const entryHash = computeAuditEntryHash(nextSeq, prevHash, requestId, recordJson);
	db.query(
		"INSERT INTO policy_halt_audit (seq, request_id, prev_hash, entry_hash, record_json, published) VALUES (?, ?, ?, ?, ?, 0)",
	).run(nextSeq, requestId, prevHash, entryHash, recordJson);
	db.query(
		"INSERT INTO policy_halt_audit_head (id, seq, head_hash, row_count) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, head_hash = excluded.head_hash, row_count = excluded.row_count",
	).run(nextSeq, entryHash, prevCount + 1);
	return {
		seq: nextSeq,
		requestId,
		prevHash,
		entryHash,
		record,
		published: false,
	};
}

export function appendRuleAuditInTxSync(
	db: Database,
	requestId: string,
	actor: string,
	rule: PolicyRule,
	change: "Added" | "Updated" | "Removed",
	atIso: string,
	agent?: string,
): PolicyAuditEntry {
	const scope = rule.scope;
	return appendHaltAuditInTxSync(db, `rule-change:${requestId}`, {
		kind: "rule",
		at: atIso,
		rule: rule.id,
		by: agent !== undefined ? { kind: "agent", id: agent } : { kind: "owner_device", id: actor },
		cause:
			agent !== undefined
				? { originClass: "agent", originPrincipal: agent }
				: { originClass: "owner_input", originPrincipal: actor },
		outcome: "done",
		reason: `${change} owner rule ${rule.id}`,
		...(scope.kind === "thread" ? { thread: scope.thread } : {}),
		...("project" in scope ? { project: scope.project } : {}),
	});
}

export function appendBudgetAuditInTxSync(
	db: Database,
	requestId: string,
	cap: Cap,
	change: "Added" | "Updated" | "Removed",
	atIso: string,
	actor?: { readonly kind: "owner_device" | "owner_channel" | "agent"; readonly id: string },
): PolicyAuditEntry {
	const scope = cap.scope;
	return appendHaltAuditInTxSync(db, `cap-change:${requestId}`, {
		kind: "cap",
		at: atIso,
		outcome: "done",
		...(actor !== undefined
			? {
					by: actor,
					cause: {
						originClass:
							actor.kind === "owner_channel"
								? "owner_channel"
								: actor.kind === "agent"
									? "agent"
									: "owner",
						originPrincipal: actor.id,
					},
				}
			: {}),
		reason: `${change} ${scope.kind} budget ${cap.id} (${cap.limit} ${cap.unit === "money" ? `${cap.currency} minor units` : cap.unit}, ${cap.window}, ${cap.action})`,
		...(scope.kind === "thread" && scope.ref !== undefined ? { thread: scope.ref } : {}),
		...(scope.kind === "project" && scope.ref !== undefined ? { project: scope.ref } : {}),
		...((scope.kind === "staff" || scope.kind === "chief") && scope.ref !== undefined
			? { agent: scope.ref }
			: {}),
	});
}

export interface PolicyHaltService {
	readonly apply: (
		command: HaltCommand,
		requestId: string,
		principal: HaltPrincipal,
		options?: {
			readonly plan?: HaltPlan;
			readonly skipDeliver?: boolean;
			readonly onCommitInTx?: (db: Database, receipt: HaltReceipt, nowMs: number) => void;
		},
	) => Effect.Effect<HaltReceipt, HaltError>;
	readonly beforeWake: (
		thread: string,
		agent: string,
	) => Effect.Effect<Option.Option<"user" | "host_paused">, HaltError>;
	readonly isHostPaused: Effect.Effect<boolean, HaltError>;
	readonly recoverDeliveries: () => Effect.Effect<number, HaltError>;
	readonly undoStoppedEffect: (params: {
		readonly threadId: string;
		readonly runId: string;
		readonly recordId: string;
		readonly requestId: string;
		readonly principal: HaltPrincipal;
		readonly effects: readonly StoppedEffect[];
		readonly dispatch: (
			binding: StopEffectBinding,
			dispatchId: string,
		) => Effect.Effect<void, unknown>;
	}) => Effect.Effect<{ readonly applied: true; readonly duplicate: boolean }, HaltError>;
	readonly recordAudit: (
		requestId: string,
		record: PolicyAuditRecord,
	) => Effect.Effect<PolicyAuditEntry, HaltError>;
	readonly recordRuleAudit: (
		requestId: string,
		actor: string,
		rule: PolicyRule,
		change: "Added" | "Updated" | "Removed",
		agent?: string,
	) => Effect.Effect<PolicyAuditEntry, HaltError>;
	readonly recordBudgetAudit: (
		requestId: string,
		cap: Cap,
		change: "Added" | "Updated" | "Removed",
		actor?: { readonly kind: "owner_device" | "owner_channel" | "agent"; readonly id: string },
	) => Effect.Effect<PolicyAuditEntry, HaltError>;
	readonly listAuditEntries: (
		onlyUnpublished?: boolean,
	) => Effect.Effect<readonly PolicyAuditEntry[], HaltError>;
	readonly markAuditPublished: (requestIds: readonly string[]) => Effect.Effect<void, HaltError>;
	readonly verifyAuditChain: (anchor?: {
		readonly seq: number;
		readonly hash: string;
	}) => Effect.Effect<
		{ readonly valid: boolean; readonly count: number; readonly brokenSeq?: number },
		HaltError
	>;
	readonly currentRevision: Effect.Effect<number, HaltError>;
}

export interface PolicyHaltConfig {
	readonly db: Database;
	readonly account?: string;
	readonly manages?: (
		principalId: string,
		target: ResumeTarget,
	) => Effect.Effect<boolean, HaltError>;
	readonly plan?: (target: HaltTarget) => Effect.Effect<HaltPlan, HaltError>;
	readonly deliver?: (change: HaltChange, requestId: string) => Effect.Effect<void, HaltError>;
	readonly onRevision?: (rev: number) => void;
	readonly undoWindowMs?: number;
}

export function makePolicyHaltService(config: PolicyHaltConfig): Effect.Effect<PolicyHaltService> {
	return Effect.gen(function* () {
		const { db } = config;
		ensureHaltSchema(db);
		const undoWindowMs = config.undoWindowMs ?? DEFAULT_UNDO_WINDOW_MS;
		const deliverySem = yield* Semaphore.make(1);

		const advanceRevSync = (atIso: string): number => {
			const cur = db
				.query<{ rev: number }, []>("SELECT rev FROM policy_halt_revision WHERE id = 1")
				.get();
			const nextRev = (cur?.rev ?? 0) + 1;
			db.query(
				"INSERT INTO policy_halt_revision (id, rev, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, updated_at = excluded.updated_at",
			).run(nextRev, atIso);
			return nextRev;
		};

		const appendAuditSync = (requestId: string, record: PolicyAuditRecord): PolicyAuditEntry =>
			appendHaltAuditInTxSync(db, requestId, record);

		const retainedSync = (
			scope: HaltExtendedScope,
			target: string,
		): { readonly set_by: string; readonly cascade_of: string | null } | undefined => {
			if (scope === "parked") {
				return (
					db
						.query<{ set_by: string; cascade_of: string | null }, [string]>(
							"SELECT set_by, cascade_of FROM policy_halted_calls WHERE target = ?",
						)
						.get(target) ?? undefined
				);
			}
			return (
				db
					.query<{ set_by: string; cascade_of: string | null }, [string, string]>(
						"SELECT set_by, cascade_of FROM policy_halts WHERE scope = ? AND target = ?",
					)
					.get(scope, target) ?? undefined
			);
		};

		const releaseCascadeSync = (
			node: { readonly scope: HaltExtendedScope; readonly target: string },
			hold: { readonly cascade_of: string | null; readonly set_by: string },
			cause: string | undefined,
			manager: string | null,
		): boolean => {
			const { scope, target } = node;
			if (cause === undefined && manager === null) {
				db.query("DELETE FROM policy_halt_cascades WHERE scope = ? AND target = ?").run(
					scope,
					target,
				);
				return true;
			}
			db.query(
				"DELETE FROM policy_halt_cascades WHERE scope = ? AND target = ? AND (? IS NULL OR cascade_of = ?) AND (? IS NULL OR set_by = ?)",
			).run(scope, target, cause ?? null, cause ?? null, manager, manager);
			if (
				(cause !== undefined && hold.cascade_of !== cause) ||
				(manager !== null && hold.set_by !== manager)
			) {
				return false;
			}
			const next = db
				.query<
					{ cascade_of: string; set_by: string; set_at: string; reason: string | null },
					[string, string]
				>(
					"SELECT cascade_of, set_by, set_at, reason FROM policy_halt_cascades WHERE scope = ? AND target = ? ORDER BY set_at, cascade_of LIMIT 1",
				)
				.get(scope, target);
			if (!next) return true;
			if (scope === "parked") {
				db.query(
					"UPDATE policy_halted_calls SET cascade_of = ?, set_by = ?, set_at = ?, reason = ? WHERE target = ?",
				).run(next.cascade_of, next.set_by, next.set_at, next.reason, target);
			} else {
				db.query(
					"UPDATE policy_halts SET cascade_of = ?, set_by = ?, set_at = ?, reason = ? WHERE scope = ? AND target = ?",
				).run(next.cascade_of, next.set_by, next.set_at, next.reason, scope, target);
			}
			return false;
		};

		const recoverDeliveries: PolicyHaltService["recoverDeliveries"] = () =>
			deliverySem.withPermit(
				Effect.gen(function* () {
					if (config.deliver === undefined) return 0;
					let deliveredCount = 0;
					for (;;) {
						const pending = yield* Effect.try({
							try: () =>
								db
									.query<{ seq: number; request_id: string; body: string }, []>(
										"SELECT seq, request_id, body FROM policy_halt_deliveries WHERE delivered = 0 ORDER BY seq ASC LIMIT 1",
									)
									.get() ?? undefined,
							catch: (error) =>
								new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
						});
						if (pending === undefined) return deliveredCount;
						const change = JSON.parse(pending.body) as HaltChange;
						yield* config.deliver(change, pending.request_id);
						const nowMs = yield* Clock.currentTimeMillis;
						yield* Effect.try({
							try: () => {
								db.query(
									"UPDATE policy_halt_deliveries SET delivered = 1, delivered_ms = ? WHERE seq = ?",
								).run(nowMs, pending.seq);
							},
							catch: (error) =>
								new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
						});
						deliveredCount++;
					}
				}),
			);

		const apply: PolicyHaltService["apply"] = (input, requestId, principal, options) =>
			Effect.gen(function* () {
				const command = structuredClone(input);
				const target: ResumeTarget =
					command.kind === "stop" ? { scope: "thread", target: command.thread } : command.target;
				if (
					!requestId ||
					!target.target ||
					!["host", "thread", "agent", "parked"].includes(target.scope) ||
					(target.scope === "parked" && command.kind !== "resume") ||
					(target.scope === "host" && target.target !== "*")
				) {
					return yield* new HaltError({ code: "invalid_target", message: "Invalid stop target." });
				}
				if (
					!principal.id ||
					!["owner_device", "owner_channel", "manager"].includes(principal.kind)
				) {
					return yield* new HaltError({ code: "unauthorised", message: "Unauthorised stop." });
				}
				if (principal.kind === "manager") {
					if (target.scope === "host") {
						return yield* new HaltError({
							code: "manager_scope_denied",
							message: "A manager cannot pause or resume the host.",
						});
					}
					if (config.manages === undefined) {
						return yield* new HaltError({
							code: "manager_scope_denied",
							message: "Manager scope verifier is not configured.",
						});
					}
					const ok = yield* config.manages(principal.id, target);
					if (!ok) {
						return yield* new HaltError({
							code: "manager_scope_denied",
							message: "A manager can control only its staff.",
						});
					}
				}

				const actor = canonicalJson(principal);
				const manager = principal.kind === "manager" ? actor : null;
				const digest = canonicalJson({ actor, command });

				const existingReq = yield* Effect.try({
					try: () =>
						db
							.query<{ digest: string; result_json: string }, [string]>(
								"SELECT digest, result_json FROM policy_halt_requests WHERE request_id = ?",
							)
							.get(requestId) ?? undefined,
					catch: (error) =>
						new HaltError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				if (existingReq !== undefined) {
					if (existingReq.digest !== digest) {
						return yield* new HaltError({
							code: "idempotency_conflict",
							message: "Halt requestId already used with a different command.",
						});
					}
					if (options?.skipDeliver !== true) {
						yield* recoverDeliveries();
					}
					return {
						...(JSON.parse(existingReq.result_json) as HaltReceipt),
						duplicate: true,
					};
				}

				const plan: HaltPlan =
					options?.plan ??
					(command.kind === "resume"
						? { members: [] }
						: config.plan !== undefined
							? yield* config.plan(
									command.kind === "stop"
										? { scope: "thread", target: command.thread }
										: command.target,
								)
							: { members: [] });

				const nowMs = yield* Clock.currentTimeMillis;
				const atIso = new Date(nowMs).toISOString();

				const outcome = yield* Effect.try({
					try: () =>
						db
							.transaction((): { readonly receipt: HaltReceipt; readonly duplicate: boolean } => {
								const insideReq = db
									.query<{ digest: string; result_json: string }, [string]>(
										"SELECT digest, result_json FROM policy_halt_requests WHERE request_id = ?",
									)
									.get(requestId);
								if (insideReq !== null) {
									if (insideReq.digest !== digest) {
										throw new HaltError({
											code: "idempotency_conflict",
											message: "Halt requestId already used with a different command.",
										});
									}
									return {
										receipt: {
											...(JSON.parse(insideReq.result_json) as HaltReceipt),
											duplicate: true,
										},
										duplicate: true,
									};
								}

								const root = retainedSync(target.scope, target.target);
								if (command.kind === "resume" && manager !== null && root !== undefined) {
									const hasManagerCascade =
										db
											.query<{ ok: number }, [string, string, string]>(
												"SELECT 1 AS ok FROM policy_halt_cascades WHERE scope = ? AND target = ? AND set_by = ? LIMIT 1",
											)
											.get(target.scope, target.target, manager) !== null;
									if (root.set_by !== manager && !hasManagerCascade) {
										throw new HaltError({
											code: "manager_scope_denied",
											message: "A manager can resume only its own pause.",
										});
									}
								}

								const changes: HaltChange[] = [];
								let targetStillHeld = false;
								const reason: "user" | "host_paused" =
									target.scope === "host" ? "host_paused" : "user";
								const members: HaltMember[] = [...plan.members];

								if (command.kind === "resume" && root !== undefined) {
									const cause = canonicalJson(target);
									const cascadeRows = db
										.query<
											{ scope: "thread" | "agent" | "parked"; target: string },
											[string, string | null, string | null]
										>(
											"SELECT scope, target FROM policy_halt_cascades WHERE cascade_of = ? AND (? IS NULL OR set_by = ?)",
										)
										.all(cause, manager, manager);
									for (const row of cascadeRows) members.push(row);
								}

								const group: {
									readonly scope: HaltExtendedScope;
									readonly target: string;
									readonly runId?: string;
								}[] = [
									{
										...target,
										...(plan.runId !== undefined ? { runId: plan.runId } : {}),
									},
									...members,
								];
								const visited = new Set<string>();
								for (const node of group) {
									const key = canonicalJson([node.scope, node.target]);
									if (visited.has(key)) continue;
									visited.add(key);
									const inherited = node.scope !== target.scope || node.target !== target.target;
									const cascadeOf = inherited ? canonicalJson(target) : undefined;
									const hold = retainedSync(node.scope, node.target);
									const change: HaltChange = {
										actor: principal,
										kind: command.kind,
										scope: node.scope,
										target: node.target,
										reason,
										...(node.runId !== undefined ? { runId: node.runId } : {}),
										...(cascadeOf !== undefined ? { cascadeOf } : {}),
									};

									if (command.kind === "resume") {
										if (hold === undefined) continue;
										if (!releaseCascadeSync(node, hold, cascadeOf, manager)) {
											if (!inherited) targetStillHeld = true;
											continue;
										}
										if (node.scope === "parked") {
											db.query("DELETE FROM policy_halted_calls WHERE target = ?").run(node.target);
										} else {
											db.query("DELETE FROM policy_halts WHERE scope = ? AND target = ?").run(
												node.scope,
												node.target,
											);
										}
									} else if (command.kind === "pause" || inherited) {
										const rowReason = command.kind === "pause" ? (command.reason ?? null) : null;
										if (cascadeOf !== undefined) {
											db.query(
												"INSERT INTO policy_halt_cascades (cascade_of, scope, target, set_by, set_at, reason) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(cascade_of, scope, target) DO NOTHING",
											).run(cascadeOf, node.scope, node.target, actor, atIso, rowReason);
										}
										if (hold !== undefined && (inherited || hold.cascade_of === null)) {
											if (command.kind === "stop" && node.runId !== undefined) changes.push(change);
											continue;
										}
										if (node.scope === "parked") {
											db.query(
												"INSERT OR REPLACE INTO policy_halted_calls (target, set_by, set_at, reason, cascade_of) VALUES (?, ?, ?, ?, ?)",
											).run(node.target, actor, atIso, rowReason, cascadeOf ?? null);
										} else {
											db.query(
												"INSERT INTO policy_halts (scope, target, set_by, set_at, reason, cascade_of) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope, target) DO UPDATE SET set_by = excluded.set_by, set_at = excluded.set_at, reason = excluded.reason, cascade_of = excluded.cascade_of",
											).run(node.scope, node.target, actor, atIso, rowReason, cascadeOf ?? null);
										}
									} else if (node.runId === undefined) {
										continue;
									}
									changes.push(change);
								}

								const rev = advanceRevSync(atIso);
								const applied = changes.length > 0 || targetStillHeld;
								const actionText =
									command.kind === "stop"
										? applied
											? "Requested run stop"
											: "No active run to stop"
										: command.kind === "resume"
											? `Resumed ${target.scope}`
											: `Paused ${target.scope}`;
								const auditReason = targetStillHeld
									? `Released a pause on the ${target.scope} while another pause remains`
									: !applied && command.kind !== "stop"
										? `No change to ${target.scope} pause`
										: target.scope === "parked"
											? `${actionText} call ${target.target}`
											: command.kind === "pause" && command.reason !== undefined
												? `${actionText}: ${command.reason}`
												: actionText;

								appendAuditSync(`halt-control:${requestId}`, {
									at: atIso,
									kind: command.kind === "resume" ? "resume" : "halt",
									...(target.scope === "thread" ? { thread: target.target } : {}),
									...(target.scope === "agent" ? { agent: target.target } : {}),
									...(plan.runId !== undefined ? { run: plan.runId } : {}),
									by: {
										kind: principal.kind === "manager" ? "agent" : principal.kind,
										id: principal.id,
									},
									cause: {
										originClass:
											principal.kind === "manager"
												? "agent"
												: principal.kind === "owner_channel"
													? "owner_channel"
													: "owner",
										originPrincipal: principal.id,
									},
									...(command.kind !== "stop" ? { outcome: "done" } : {}),
									reason: auditReason,
								});

								for (let index = 0; index < changes.length; index++) {
									const change = changes[index];
									if (!change) continue;
									db.query(
										"INSERT INTO policy_halt_deliveries (request_id, body, rev, delivered) VALUES (?, ?, ?, 0)",
									).run(`${requestId}:${index}`, canonicalJson(change), rev);
								}

								const builtReceipt: HaltReceipt = {
									applied,
									rev,
									...(plan.runId !== undefined ? { runId: plan.runId } : {}),
								};
								db.query(
									"INSERT INTO policy_halt_requests (request_id, digest, result_json, created_ms) VALUES (?, ?, ?, ?)",
								).run(requestId, digest, canonicalJson(builtReceipt), nowMs);
								options?.onCommitInTx?.(db, builtReceipt, nowMs);
								return { receipt: builtReceipt, duplicate: false };
							})
							.immediate(),
					catch: (error) =>
						error instanceof HaltError
							? error
							: new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});

				if (!outcome.duplicate) {
					config.onRevision?.(outcome.receipt.rev);
				}
				if (options?.skipDeliver !== true) {
					yield* recoverDeliveries();
				}
				return outcome.receipt;
			});

		const beforeWake: PolicyHaltService["beforeWake"] = (thread, agent) =>
			Effect.try({
				try: () => {
					const row =
						config.account !== undefined
							? db
									.query<{ scope: string }, [string, string, string]>(
										"SELECT scope FROM policy_halts WHERE (scope = 'account' AND target = ?) OR (scope = 'host' AND target = '*') OR (scope = 'thread' AND target = ?) OR (scope = 'agent' AND target = ?) ORDER BY (scope IN ('host', 'account')) DESC LIMIT 1",
									)
									.get(config.account, thread, agent)
							: db
									.query<{ scope: string }, [string, string]>(
										"SELECT scope FROM policy_halts WHERE scope = 'account' OR (scope = 'host' AND target = '*') OR (scope = 'thread' AND target = ?) OR (scope = 'agent' AND target = ?) ORDER BY (scope IN ('host', 'account')) DESC LIMIT 1",
									)
									.get(thread, agent);
					if (!row) return Option.none<"user" | "host_paused">();
					return Option.some<"user" | "host_paused">(
						row.scope === "host" || row.scope === "account" ? "host_paused" : "user",
					);
				},
				catch: (error) =>
					new HaltError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const isHostPaused: PolicyHaltService["isHostPaused"] = Effect.try({
			try: () => {
				const row =
					config.account !== undefined
						? db
								.query<{ ok: number }, [string]>(
									"SELECT 1 AS ok FROM policy_halts WHERE (scope = 'account' AND target = ?) OR (scope = 'host' AND target = '*') LIMIT 1",
								)
								.get(config.account)
						: db
								.query<{ ok: number }, []>(
									"SELECT 1 AS ok FROM policy_halts WHERE scope = 'account' OR (scope = 'host' AND target = '*') LIMIT 1",
								)
								.get();
				return row !== null;
			},
			catch: (error) =>
				new HaltError({
					code: "storage_error",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const undoStoppedEffect: PolicyHaltService["undoStoppedEffect"] = (params) =>
			Effect.gen(function* () {
				if (
					!params.principal.id ||
					(params.principal.kind !== "owner_device" && params.principal.kind !== "owner_channel")
				) {
					return yield* new HaltError({
						code: "unauthorised",
						message: "Only the owner can undo a stopped effect.",
					});
				}
				if (!params.requestId || !params.recordId) {
					return yield* new HaltError({
						code: "invalid_target",
						message: "Missing undo identity.",
					});
				}
				const nowMs = yield* Clock.currentTimeMillis;

				const prepared = yield* Effect.try({
					try: () =>
						db
							.transaction(() => {
								const digest = canonicalJson({
									actor: params.principal,
									threadId: params.threadId,
									runId: params.runId,
									recordId: params.recordId,
								});
								const existingReq = db
									.query<{ digest: string }, [string]>(
										"SELECT digest FROM policy_halt_undo_requests WHERE request_id = ?",
									)
									.get(params.requestId);
								if (existingReq && existingReq.digest !== digest) {
									throw new HaltError({
										code: "idempotency_conflict",
										message: "Undo requestId already used for another target.",
									});
								}

								const existingEffect = db
									.query<
										{
											entry: string;
											effect_key: string | null;
											dispatch_id: string;
											delivered: number;
										},
										[string, string, string]
									>(
										"SELECT entry, effect_key, dispatch_id, delivered FROM policy_halt_undo_effects WHERE thread = ? AND run = ? AND record_id = ?",
									)
									.get(params.threadId, params.runId, params.recordId);

								if (existingEffect) {
									db.query(
										"INSERT OR IGNORE INTO policy_halt_undo_requests (request_id, digest, created_ms) VALUES (?, ?, ?)",
									).run(params.requestId, digest, nowMs);
									if (existingEffect.delivered === 1) {
										return {
											entry: existingEffect.entry,
											effectKey: existingEffect.effect_key ?? "",
											dispatchId: existingEffect.dispatch_id,
											delivered: true,
										};
									}
									return {
										entry: existingEffect.entry,
										effectKey: existingEffect.effect_key ?? "",
										dispatchId: existingEffect.dispatch_id,
										delivered: false,
									};
								}

								const stopDelivery = db
									.query<{ delivered_ms: number | null }, [string, string]>(
										"SELECT delivered_ms FROM policy_halt_deliveries WHERE delivered = 1 AND json_extract(body, '$.kind') = 'stop' AND json_extract(body, '$.scope') = 'thread' AND json_extract(body, '$.target') = ? AND json_extract(body, '$.runId') = ? ORDER BY seq DESC LIMIT 1",
									)
									.get(params.threadId, params.runId);
								if (!stopDelivery) {
									throw new HaltError({
										code: "no_acknowledged_stop",
										message: "This run has no acknowledged stop.",
									});
								}
								if (
									stopDelivery.delivered_ms !== null &&
									nowMs - stopDelivery.delivered_ms > undoWindowMs
								) {
									throw new HaltError({
										code: "undo_window_expired",
										message: "The stop undo window has expired.",
									});
								}

								const matching = params.effects.filter(
									(effect) =>
										effect.outcome === "done" && effect.undo?.recordId === params.recordId,
								);
								const targetEffect = matching[0];
								if (matching.length !== 1 || !targetEffect?.entry || !targetEffect.effectKey) {
									throw new HaltError({
										code: "undo_not_available",
										message: "This stopped action has no unique available undo.",
									});
								}

								db.query(
									"INSERT OR IGNORE INTO policy_halt_undo_requests (request_id, digest, created_ms) VALUES (?, ?, ?)",
								).run(params.requestId, digest, nowMs);
								db.query(
									"INSERT OR IGNORE INTO policy_halt_undo_effects (thread, run, record_id, entry, effect_key, dispatch_id, delivered) VALUES (?, ?, ?, ?, ?, ?, 0)",
								).run(
									params.threadId,
									params.runId,
									params.recordId,
									targetEffect.entry,
									targetEffect.effectKey,
									params.requestId,
								);

								return {
									entry: targetEffect.entry,
									effectKey: targetEffect.effectKey,
									dispatchId: params.requestId,
									delivered: false,
								};
							})
							.immediate(),
					catch: (error) =>
						error instanceof HaltError
							? error
							: new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});

				if (prepared.delivered) {
					return { applied: true as const, duplicate: true };
				}

				yield* params
					.dispatch(
						{
							thread: params.threadId,
							run: params.runId,
							entry: prepared.entry,
							effectKey: prepared.effectKey,
							recordId: params.recordId,
						},
						prepared.dispatchId,
					)
					.pipe(
						Effect.mapError(
							(error) =>
								new HaltError({
									code: "delivery_failed",
									message: error instanceof Error ? error.message : String(error),
								}),
						),
					);

				yield* Effect.try({
					try: () => {
						db.query("UPDATE policy_halt_undo_effects SET delivered = 1 WHERE dispatch_id = ?").run(
							prepared.dispatchId,
						);
					},
					catch: (error) =>
						new HaltError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});

				return { applied: true as const, duplicate: false };
			});

		const recordAudit: PolicyHaltService["recordAudit"] = (requestId, record) =>
			Effect.try({
				try: () => db.transaction(() => appendAuditSync(requestId, record)).immediate(),
				catch: (error) =>
					error instanceof HaltError
						? error
						: new HaltError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const recordRuleAudit: PolicyHaltService["recordRuleAudit"] = (
			requestId,
			actor,
			rule,
			change,
			agent,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () =>
						db
							.transaction(() =>
								appendRuleAuditInTxSync(
									db,
									requestId,
									actor,
									rule,
									change,
									new Date(nowMs).toISOString(),
									agent,
								),
							)
							.immediate(),
					catch: (error) =>
						error instanceof HaltError
							? error
							: new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const recordBudgetAudit: PolicyHaltService["recordBudgetAudit"] = (
			requestId,
			cap,
			change,
			actor,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () =>
						db
							.transaction(() =>
								appendBudgetAuditInTxSync(
									db,
									requestId,
									cap,
									change,
									new Date(nowMs).toISOString(),
									actor,
								),
							)
							.immediate(),
					catch: (error) =>
						error instanceof HaltError
							? error
							: new HaltError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const listAuditEntries: PolicyHaltService["listAuditEntries"] = (onlyUnpublished = false) =>
			Effect.try({
				try: () => {
					const sql = onlyUnpublished
						? "SELECT seq, request_id, prev_hash, entry_hash, record_json, published FROM policy_halt_audit WHERE published = 0 ORDER BY seq ASC"
						: "SELECT seq, request_id, prev_hash, entry_hash, record_json, published FROM policy_halt_audit ORDER BY seq ASC";
					return db
						.query<
							{
								seq: number;
								request_id: string;
								prev_hash: string;
								entry_hash: string;
								record_json: string;
								published: number;
							},
							[]
						>(sql)
						.all()
						.map((row) => ({
							seq: row.seq,
							requestId: row.request_id,
							prevHash: row.prev_hash,
							entryHash: row.entry_hash,
							record: JSON.parse(row.record_json) as PolicyAuditRecord,
							published: row.published === 1,
						}));
				},
				catch: (error) =>
					new HaltError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const markAuditPublished: PolicyHaltService["markAuditPublished"] = (requestIds) =>
			Effect.try({
				try: () => {
					if (requestIds.length === 0) return;
					db.query(
						"UPDATE policy_halt_audit SET published = 1 WHERE request_id IN (SELECT value FROM json_each(?))",
					).run(JSON.stringify(requestIds));
				},
				catch: (error) =>
					new HaltError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const verifyAuditChain: PolicyHaltService["verifyAuditChain"] = (anchor) =>
			Effect.try({
				try: () => {
					const head = db
						.query<{ seq: number; head_hash: string; row_count: number }, []>(
							"SELECT seq, head_hash, row_count FROM policy_halt_audit_head WHERE id = 1",
						)
						.get();
					const rows = db
						.query<
							{
								seq: number;
								request_id: string;
								prev_hash: string;
								entry_hash: string;
								record_json: string;
							},
							[]
						>(
							"SELECT seq, request_id, prev_hash, entry_hash, record_json FROM policy_halt_audit ORDER BY seq ASC",
						)
						.all();
					if (anchor !== undefined && anchor.seq > 0) {
						const anchoredRow = rows[anchor.seq - 1];
						if (
							rows.length < anchor.seq ||
							anchoredRow === undefined ||
							anchoredRow.seq !== anchor.seq ||
							anchoredRow.entry_hash !== anchor.hash
						) {
							return { valid: false, count: rows.length, brokenSeq: anchor.seq };
						}
					}
					if (head !== null && rows.length !== head.row_count) {
						return { valid: false, count: rows.length, brokenSeq: head.seq };
					}
					if (head === null && rows.length > 0) {
						return { valid: false, count: rows.length, brokenSeq: rows[0]?.seq ?? 1 };
					}
					let expectedPrev = ZERO_CHAIN_HASH;
					for (let index = 0; index < rows.length; index++) {
						const row = rows[index];
						if (!row) continue;
						const expectedSeq = index + 1;
						const expectedHash = computeAuditEntryHash(
							row.seq,
							expectedPrev,
							row.request_id,
							row.record_json,
						);
						if (
							row.seq !== expectedSeq ||
							row.prev_hash !== expectedPrev ||
							row.entry_hash !== expectedHash
						) {
							return { valid: false, count: rows.length, brokenSeq: row.seq };
						}
						expectedPrev = row.entry_hash;
					}
					if (head !== null) {
						const lastSeq = rows[rows.length - 1]?.seq ?? 0;
						if (lastSeq !== head.seq || expectedPrev !== head.head_hash) {
							return { valid: false, count: rows.length, brokenSeq: head.seq };
						}
					}
					return { valid: true, count: rows.length };
				},
				catch: (error) =>
					new HaltError({
						code: "storage_error",
						message: error instanceof Error ? error.message : String(error),
					}),
			});

		const currentRevision: PolicyHaltService["currentRevision"] = Effect.try({
			try: () =>
				db.query<{ rev: number }, []>("SELECT rev FROM policy_halt_revision WHERE id = 1").get()
					?.rev ?? 0,
			catch: (error) =>
				new HaltError({
					code: "storage_error",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		return {
			apply,
			beforeWake,
			isHostPaused,
			recoverDeliveries,
			undoStoppedEffect,
			recordAudit,
			recordRuleAudit,
			recordBudgetAudit,
			listAuditEntries,
			markAuditPublished,
			verifyAuditChain,
			currentRevision,
		};
	});
}
