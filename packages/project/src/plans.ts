import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256, toOwnedBytes } from "@hudson/protocol/crypto";
import type { HarnessKind } from "@hudson/protocol/harness-models";
import type { StoreError } from "@hudson/store/errors";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { readableMemoryAudience } from "./executive-memory.ts";
import { canAccessPrivateMemory, explainMemoryEntry, type MemoryEntryRecord } from "./memory.ts";
import { type MemoryReadArgs, searchScopeMemory, type UtilityAbortError } from "./memory-search.ts";
import { routeMemberObservation } from "./mission-sweeps.ts";
import { isAudienceVisible } from "./projection.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	type ProjectStorageError,
	runSyncSavepointOutcome,
} from "./storage.ts";

interface ReceiptCutoverRecord {
	readonly homeId: string;
	readonly cutoverSeq: number;
	readonly cutoverAt: number;
	readonly producerGenerations: Readonly<Record<string, number>>;
	readonly legacyClosed: boolean;
}

export function persistReceiptCutover(
	conn: SqliteConnection,
	input: {
		readonly homeId: string;
		readonly cutoverSeq: number;
		readonly producerGenerations: Readonly<Record<string, number>>;
		readonly nowMs: number;
	},
): Effect.Effect<ReceiptCutoverRecord, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "plan059_cutover", (tx) => {
		assertProjectHomeWritableSync(tx);
		tx.run(
			`INSERT INTO receipt_cutover(home_id, cutover_seq, cutover_at, producer_generations_json, legacy_closed)
			 VALUES(?, ?, ?, ?, 0)
			 ON CONFLICT(home_id) DO UPDATE SET
				cutover_seq = MIN(cutover_seq, excluded.cutover_seq),
				producer_generations_json = excluded.producer_generations_json`,
			input.homeId,
			input.cutoverSeq,
			input.nowMs,
			canonicalJson(input.producerGenerations),
		);
		tx.run(
			"UPDATE mem_scope_meta SET cutover_at = COALESCE(cutover_at, ?) WHERE cutover_at IS NULL",
			input.nowMs,
		);
		const row = tx.get<{
			readonly home_id: string;
			readonly cutover_seq: number;
			readonly cutover_at: number;
			readonly producer_generations_json: string;
			readonly legacy_closed: number;
		}>("SELECT * FROM receipt_cutover WHERE home_id = ?", input.homeId);
		if (!row) {
			throw new Error(`Missing inserted receipt_cutover row '${input.homeId}'.`);
		}
		return {
			homeId: row.home_id,
			cutoverSeq: row.cutover_seq,
			cutoverAt: row.cutover_at,
			producerGenerations: JSON.parse(row.producer_generations_json) as Record<string, number>,
			legacyClosed: row.legacy_closed === 1,
		};
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function reconcileCutoverReceipt(
	conn: SqliteConnection,
	input: {
		readonly homeId?: string;
		readonly legacyKey: string;
		readonly canonicalKey: string;
		readonly callerDigest: string;
		readonly callDigest: string;
		readonly nowMs: number;
	},
): Effect.Effect<
	{
		readonly status: "matched_canonical" | "copied_from_legacy" | "absent";
		readonly responseJson?: string;
	},
	ProjectStorageError | RefusalSignal
> {
	return runSyncSavepointOutcome(conn, "plan059_reconcile", (tx) => {
		const cutover =
			input.homeId !== undefined
				? tx.get<{ readonly cutover_seq: number; readonly legacy_closed: number }>(
						"SELECT cutover_seq, legacy_closed FROM receipt_cutover WHERE home_id = ?",
						input.homeId,
					)
				: tx.get<{ readonly cutover_seq: number; readonly legacy_closed: number }>(
						"SELECT cutover_seq, legacy_closed FROM receipt_cutover LIMIT 1",
					);
		const canonicalRow = tx.get<{
			readonly caller_digest: string;
			readonly call_digest: string;
			readonly response_json: string;
		}>(
			"SELECT caller_digest, call_digest, response_json FROM receipts WHERE idempotency_key = ?",
			input.canonicalKey,
		);
		const legacyRow = tx.get<{
			readonly request_id: string;
			readonly caller_digest: string;
			readonly call_digest: string;
			readonly op: string;
			readonly status: string;
			readonly response_json: string;
			readonly op_seq: number;
			readonly interaction_id: string | null;
			readonly interaction_closed: number;
		}>(
			"SELECT request_id, caller_digest, call_digest, op, status, response_json, op_seq, interaction_id, interaction_closed FROM receipts WHERE idempotency_key = ?",
			input.legacyKey,
		);

		if (canonicalRow && legacyRow) {
			if (
				canonicalRow.response_json !== legacyRow.response_json ||
				canonicalRow.caller_digest !== input.callerDigest ||
				canonicalRow.call_digest !== input.callDigest
			) {
				throw new RefusalSignal("idempotency_conflict", {
					detail: "Legacy and canonical receipts disagree across cutover.",
				});
			}
			return { status: "matched_canonical" as const, responseJson: canonicalRow.response_json };
		}
		if (canonicalRow) {
			if (
				canonicalRow.caller_digest !== input.callerDigest ||
				canonicalRow.call_digest !== input.callDigest
			) {
				throw new RefusalSignal("idempotency_conflict");
			}
			return { status: "matched_canonical" as const, responseJson: canonicalRow.response_json };
		}
		if (legacyRow) {
			if (cutover && (cutover.legacy_closed === 1 || legacyRow.op_seq > cutover.cutover_seq)) {
				return { status: "absent" as const };
			}
			if (
				legacyRow.caller_digest !== input.callerDigest ||
				legacyRow.call_digest !== input.callDigest
			) {
				throw new RefusalSignal("idempotency_conflict");
			}
			tx.run(
				`INSERT INTO receipts(
					idempotency_key, request_id, caller_digest, call_digest, op, status,
					response_json, op_seq, interaction_id, interaction_closed, created_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.canonicalKey,
				legacyRow.request_id,
				legacyRow.caller_digest,
				legacyRow.call_digest,
				legacyRow.op,
				legacyRow.status,
				legacyRow.response_json,
				legacyRow.op_seq,
				legacyRow.interaction_id,
				legacyRow.interaction_closed,
				input.nowMs,
			);
			return { status: "copied_from_legacy" as const, responseJson: legacyRow.response_json };
		}
		return { status: "absent" as const };
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function executeUnifiedMemoryRead(
	conn: SqliteConnection,
	args: MemoryReadArgs,
): Effect.Effect<unknown, ProjectStorageError | RefusalSignal | UtilityAbortError> {
	if (args.mode === "explain") {
		if (!args.entryId) return Effect.fail(new RefusalSignal("invalid_memory"));
		return explainMemoryEntry(conn, args.scope, args.entryId, args.seat);
	}
	if (args.mode === "search") {
		return searchScopeMemory(conn, {
			scope: args.scope,
			query: args.query ?? "",
			seat: args.seat,
			requestId: args.requestId,
			...(args.offset !== undefined ? { offset: args.offset } : {}),
			...(args.limit !== undefined ? { limit: args.limit } : {}),
			...(args.includeRetired !== undefined ? { includeRetired: args.includeRetired } : {}),
			nowMs: args.nowMs,
		});
	}
	const includePrivate = canAccessPrivateMemory(args.seat);
	return conn
		.readQueryOnly((tx) => {
			const scopeMeta = tx.get<{ readonly revoked: number }>(
				"SELECT revoked FROM mem_scope_meta WHERE scope = ?",
				args.scope,
			);
			if (scopeMeta?.revoked === 1) {
				return {
					ok: false as const,
					refusal: new RefusalSignal("scope_unavailable", {
						detail: `Memory scope '${args.scope}' is revoked.`,
					}),
				};
			}
			// invariant(AD-29/Privacy): apply SQL privacy predicates on get and list so unauthorized callers never see owner_private entries.
			const privacyClause = `(? = 1 OR (privacy = 'normal' AND COALESCE(legacy_category, '') <> 'personal')) AND ${readableMemoryAudience}`;
			if (args.mode === "get") {
				if (!args.entryId)
					return { ok: false as const, refusal: new RefusalSignal("invalid_memory") };
				const row = tx.get<MemoryEntryRecord>(
					`SELECT * FROM mem_entry e
					 WHERE id = ? AND scope = ? AND status <> 'forgotten' AND ${privacyClause}`,
					args.entryId,
					args.scope,
					includePrivate ? 1 : 0,
					args.seat,
					args.seat,
				);
				if (!row) return { ok: false as const, refusal: new RefusalSignal("not_found") };
				return { ok: true as const, value: row as unknown };
			}
			const statusClause =
				args.includeRetired === true ? "status IN ('active', 'retired')" : "status = 'active'";
			const rows =
				args.category !== undefined
					? tx.all<MemoryEntryRecord>(
							`SELECT * FROM mem_entry e
							 WHERE scope = ? AND ${statusClause} AND category = ? AND ${privacyClause}
							 ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?`,
							args.scope,
							args.category,
							includePrivate ? 1 : 0,
							args.seat,
							args.seat,
							args.limit ?? 50,
							args.offset ?? 0,
						)
					: tx.all<MemoryEntryRecord>(
							`SELECT * FROM mem_entry e
							 WHERE scope = ? AND ${statusClause} AND ${privacyClause}
							 ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?`,
							args.scope,
							includePrivate ? 1 : 0,
							args.seat,
							args.seat,
							args.limit ?? 50,
							args.offset ?? 0,
						);
			return { ok: true as const, value: rows as unknown };
		})
		.pipe(Effect.flatMap((res) => (res.ok ? Effect.succeed(res.value) : Effect.fail(res.refusal))));
}

interface ManagedLaunchRequest {
	readonly causeKey: string;
	readonly actorId: string;
	readonly targetHostId: string;
	readonly projectId?: string;
	readonly roleId?: string;
	readonly seatId?: string;
	readonly workspacePath: string;
	readonly accessMode: "workspace" | "read_only" | "full";
	readonly harness: HarnessKind;
	readonly model: string;
	readonly effort?: "low" | "medium" | "high";
}

interface HostLaunchCapabilities {
	readonly installedHarnesses: readonly HarnessKind[];
	readonly availableModels: readonly string[];
	readonly subscriptionActive: boolean;
}

interface ManagedLaunchReservation {
	readonly reservationId: string;
	readonly threadId: string;
	readonly specDigest: string;
	readonly ready: boolean;
	readonly readinessReason?: string;
	readonly spec: ManagedLaunchRequest;
	readonly replayed: boolean;
}

export class ManagedLaunchCoordinator {
	private readonly reservations = new Map<string, ManagedLaunchReservation>();

	prepareAndReserve(
		request: ManagedLaunchRequest,
		hostCaps: HostLaunchCapabilities,
	): ManagedLaunchReservation {
		const specDigest = hexEncode(sha256(new TextEncoder().encode(canonicalJson(request))));
		const reservationId = derivedKey(
			"hudson/plan060/reservation/v1",
			request.targetHostId,
			request.causeKey,
		);
		const existing = this.reservations.get(reservationId);
		if (existing) {
			if (existing.specDigest !== specDigest) {
				throw new RefusalSignal("idempotency_conflict", {
					detail: `Managed launch reservation '${reservationId}' conflicts with different spec.`,
				});
			}
			return { ...existing, replayed: true };
		}

		const threadSuffix = derivedKey(
			"hudson/plan060/thread/v1",
			request.targetHostId,
			request.causeKey,
		);
		const threadId = `thr_01${threadSuffix.toUpperCase().slice(0, 24)}`;

		let ready = true;
		let readinessReason: string | undefined;
		if (!hostCaps.subscriptionActive) {
			ready = false;
			readinessReason = "subscription_inactive";
		} else if (!hostCaps.installedHarnesses.includes(request.harness)) {
			ready = false;
			readinessReason = `harness_unavailable:${request.harness}`;
		} else if (!hostCaps.availableModels.includes(request.model)) {
			ready = false;
			readinessReason = `model_unavailable:${request.model}`;
		}

		const reservation: ManagedLaunchReservation = {
			reservationId,
			threadId,
			specDigest,
			ready,
			...(readinessReason !== undefined ? { readinessReason } : {}),
			spec: request,
			replayed: false,
		};
		if (ready) {
			this.reservations.set(reservationId, reservation);
		}
		return reservation;
	}
}

export const PROJECT_CONTEXT_CAPABILITY = "project-context.v1";

interface CrossProjectReadItem {
	readonly id: string;
	readonly sourceProjectId: string;
	readonly audience: readonly string[];
	readonly snippet: string;
}

export function readCrossProjectContext(input: {
	readonly callerAudience: readonly string[];
	readonly callerSealed: boolean;
	readonly hostCapabilities: readonly string[];
	readonly items: readonly CrossProjectReadItem[];
	readonly limit: number;
}): {
	readonly supported: boolean;
	readonly totalVisible: number;
	readonly items: readonly CrossProjectReadItem[];
	readonly readOnly: true;
} {
	if (!input.hostCapabilities.includes(PROJECT_CONTEXT_CAPABILITY)) {
		return { supported: false, totalVisible: 0, items: [], readOnly: true };
	}
	if (input.callerSealed) {
		throw new RefusalSignal("out_of_scope", {
			detail: "Sealed callers cannot perform cross-project inspection.",
		});
	}
	// invariant(Plan 061): filter audience strictly before counts, snippets, or paging.
	const visible = input.items.filter((item) =>
		isAudienceVisible(item.audience, input.callerAudience),
	);
	return {
		supported: true,
		totalVisible: visible.length,
		items: visible.slice(0, Math.max(1, Math.min(200, input.limit))),
		readOnly: true,
	};
}

interface ThreadAffiliationState {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly workItemId: string | null;
	readonly kind: "standalone" | "adopted" | "spawned" | "formal_seat";
	readonly bindingRevision: number;
	readonly placementEpoch: number;
	readonly tombstoned: boolean;
}

export function adoptOrDetachThread(
	conn: SqliteConnection,
	input: {
		readonly threadId: string;
		readonly action: "adopt" | "detach";
		readonly targetProjectId?: string;
		readonly workItemId?: string | null;
		readonly expectedProjectId: string | null;
		readonly expectedBindingRevision: number;
		readonly expectedPlacementEpoch: number;
		readonly nowMs: number;
	},
): Effect.Effect<ThreadAffiliationState, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "plan061_affiliation_cas", (tx) => {
		assertProjectHomeWritableSync(tx);
		const row = tx.get<{
			readonly thread_id: string;
			readonly project_id: string | null;
			readonly work_item_id: string | null;
			readonly kind: "standalone" | "adopted" | "spawned" | "formal_seat";
			readonly binding_revision: number;
			readonly placement_epoch: number;
			readonly tombstoned: number;
		}>("SELECT * FROM thread_affiliations WHERE thread_id = ?", input.threadId);

		if (row) {
			if (row.kind === "formal_seat") {
				throw new RefusalSignal("invalid_transition", {
					detail: "Formal staff seats cannot be adopted or detached via standalone affiliation.",
				});
			}
			if (
				row.project_id !== input.expectedProjectId ||
				row.binding_revision !== input.expectedBindingRevision ||
				row.placement_epoch !== input.expectedPlacementEpoch
			) {
				throw new RefusalSignal("conflict", {
					detail: "Thread affiliation CAS mismatch.",
					current: {
						threadId: row.thread_id,
						projectId: row.project_id,
						bindingRevision: row.binding_revision,
						placementEpoch: row.placement_epoch,
					},
				});
			}
		} else if (input.expectedProjectId !== null || input.expectedBindingRevision !== 0) {
			throw new RefusalSignal("conflict", {
				detail: "Thread affiliation does not exist yet.",
			});
		}

		if (input.action === "adopt") {
			if (!input.targetProjectId) throw new RefusalSignal("target_required");
			if (row?.project_id !== null && row?.project_id !== undefined) {
				throw new RefusalSignal("conflict", {
					detail: "Rebinding between projects requires detaching the old assignment first.",
				});
			}
			const nextRev = (row?.binding_revision ?? 0) + 1;
			tx.run(
				`INSERT INTO thread_affiliations(
					thread_id, project_id, work_item_id, kind, binding_revision, placement_epoch, tombstoned, updated_at
				) VALUES(?, ?, ?, 'adopted', ?, ?, 0, ?)
				ON CONFLICT(thread_id) DO UPDATE SET
					project_id = excluded.project_id,
					work_item_id = excluded.work_item_id,
					kind = 'adopted',
					binding_revision = excluded.binding_revision,
					placement_epoch = excluded.placement_epoch,
					tombstoned = 0,
					updated_at = excluded.updated_at`,
				input.threadId,
				input.targetProjectId,
				input.workItemId ?? null,
				nextRev,
				input.expectedPlacementEpoch,
				input.nowMs,
			);
			return {
				threadId: input.threadId,
				projectId: input.targetProjectId,
				workItemId: input.workItemId ?? null,
				kind: "adopted" as const,
				bindingRevision: nextRev,
				placementEpoch: input.expectedPlacementEpoch,
				tombstoned: false,
			};
		}

		const nextRev = (row?.binding_revision ?? 0) + 1;
		tx.run(
			`UPDATE thread_affiliations
			 SET project_id = NULL, work_item_id = NULL, kind = 'standalone', binding_revision = ?, tombstoned = 1, updated_at = ?
			 WHERE thread_id = ?`,
			nextRev,
			input.nowMs,
			input.threadId,
		);
		return {
			threadId: input.threadId,
			projectId: null,
			workItemId: null,
			kind: "standalone" as const,
			bindingRevision: nextRev,
			placementEpoch: input.expectedPlacementEpoch,
			tombstoned: true,
		};
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function intersectPrefixAudiences(
	inputAudiences: readonly (readonly string[])[],
): readonly string[] {
	if (inputAudiences.length === 0) return ["owner"];
	let current: Set<string> | null = null;
	for (const aud of inputAudiences) {
		if (aud.includes("unknown") || aud.includes("sealed") || aud.includes("owner_private")) {
			return ["owner"];
		}
		if (aud.includes("*")) continue;
		const nextSet = new Set(aud);
		if (current === null) {
			current = nextSet;
		} else {
			const intersection = new Set<string>();
			for (const member of current) {
				if (nextSet.has(member)) intersection.add(member);
			}
			current = intersection;
		}
	}
	if (current === null) return ["*"];
	if (current.size === 0) return ["owner"];
	return [...current].sort();
}

interface PublishedOwnerArtifact {
	readonly artifactId: string;
	readonly ownerId: string;
	readonly targetAudience: readonly string[];
	readonly content: string;
	readonly digest: string;
	readonly sourceProvenanceIds: readonly string[];
	readonly publishedAt: number;
}

export function publishOwnerArtifact(input: {
	readonly ownerId: string;
	readonly targetAudience: readonly string[];
	readonly selectedContent: string;
	readonly sourceProvenanceIds: readonly string[];
	readonly nowMs: number;
}): PublishedOwnerArtifact {
	const digest = hexEncode(sha256(new TextEncoder().encode(input.selectedContent)));
	const artifactId = `art_${derivedKey("hudson/plan061/pub/v1", input.ownerId, digest, String(input.nowMs))}`;
	return {
		artifactId,
		ownerId: input.ownerId,
		targetAudience: [...input.targetAudience],
		content: input.selectedContent,
		digest,
		sourceProvenanceIds: [...input.sourceProvenanceIds],
		publishedAt: input.nowMs,
	};
}

const SWEEP_OWNER_QUESTION_RECHECK_MS = 15 * 60_000;
const SWEEP_SILENT_RUNNING_PROBE_MS = 45 * 60_000;
const SWEEP_POST_SETTLEMENT_PROOF_MS = 10 * 60_000;

export interface ObservedWorker {
	readonly hostId?: string;
	readonly epoch?: number;
	readonly missionId?: string;
	readonly generation?: number;
	readonly threadId: string;
	readonly bindingId: string;
	readonly kind: "formal_seat" | "spawned" | "adopted";
	readonly runId: string | null;
	readonly sourceRevision: number;
	readonly state: "running" | "waiting_owner" | "settled" | "failed" | "idle";
	readonly hostReachable: boolean;
	readonly silentForMs: number;
	readonly settledForMs?: number;
	readonly workItemOpen?: boolean;
	readonly hasProof?: boolean;
	readonly repoId?: string;
	readonly workspaceMode?: "independent" | "shared";
	readonly changedPaths?: readonly string[];
	readonly renamedPaths?: readonly { readonly from: string; readonly to: string }[];
}

interface SweepIncident {
	readonly incidentKey: string;
	readonly reason:
		| "owner_question_link"
		| "owner_question_recheck"
		| "running_silent_probe"
		| "settled_missing_proof"
		| "terminal_failure"
		| "workspace_overlap";
	readonly bindingId: string;
	readonly detail: string;
}

interface CoordinatorSweepResult {
	readonly inspectedWorkers: number;
	readonly incidents: readonly SweepIncident[];
	readonly wakesTriggered: number;
	readonly ownerNoticesTriggered: number;
}

const MULTI_SLASH_RE = /\/+/gu;

function normalizeRepoPath(p: string): string {
	const slashed = p.replaceAll("\\", "/").replace(MULTI_SLASH_RE, "/");
	return slashed.startsWith("./") ? slashed.slice(2) : slashed;
}

export function runCoordinatorSweep(
	conn: SqliteConnection,
	workers: readonly ObservedWorker[],
	nowMs: number,
): Effect.Effect<CoordinatorSweepResult, ProjectStorageError> {
	return runSyncSavepointOutcome(conn, "plan062_sweep", (tx) => {
		const incidents: SweepIncident[] = [];
		const newlyAlerted: SweepIncident[] = [];
		const recordIncident = (
			key: string,
			bindingId: string,
			runId: string | null,
			reason: SweepIncident["reason"],
			sourceRevision: number,
			detail: string,
		): void => {
			const existing = tx.get<{ readonly source_revision: number; readonly state: string }>(
				"SELECT source_revision, state FROM coordinator_incidents WHERE incident_key = ?",
				key,
			);
			const isNewAlert =
				existing === undefined ||
				existing.state !== "open" ||
				existing.source_revision < sourceRevision;
			tx.run(
				`INSERT INTO coordinator_incidents(
					incident_key, binding_id, run_id, reason, source_revision, state, detail, count, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, 'open', ?, 1, ?, ?)
				ON CONFLICT(incident_key) DO UPDATE SET
					source_revision = MAX(source_revision, excluded.source_revision),
					state = 'open',
					count = count + 1,
					detail = excluded.detail,
					updated_at = excluded.updated_at`,
				key,
				bindingId,
				runId,
				reason,
				sourceRevision,
				detail,
				nowMs,
				nowMs,
			);
			const incident: SweepIncident = { incidentKey: key, reason, bindingId, detail };
			incidents.push(incident);
			if (isNewAlert) {
				const w = workers.find((w) => w.bindingId === bindingId && w.runId === runId);
				if (
					!w ||
					!runId ||
					!routeMemberObservation(
						tx,
						w.threadId,
						runId,
						w.hostId,
						w.epoch,
						w.missionId,
						w.generation,
						key,
						reason,
						sourceRevision,
						detail,
						nowMs,
					)
				)
					newlyAlerted.push(incident);
			}
		};

		for (const w of workers) {
			if (w.state === "waiting_owner") {
				recordIncident(
					`${w.bindingId}:${w.runId ?? "none"}:owner_question_link`,
					w.bindingId,
					w.runId,
					"owner_question_link",
					w.sourceRevision,
					"Pending owner question linked immediately.",
				);
				if (w.silentForMs >= SWEEP_OWNER_QUESTION_RECHECK_MS) {
					recordIncident(
						`${w.bindingId}:${w.runId ?? "none"}:owner_question_recheck`,
						w.bindingId,
						w.runId,
						"owner_question_recheck",
						w.sourceRevision,
						`Pending owner question silent for ${Math.floor(w.silentForMs / 60_000)}m.`,
					);
				}
			}
			if (
				w.state === "running" &&
				w.silentForMs >= SWEEP_SILENT_RUNNING_PROBE_MS &&
				w.hostReachable
			) {
				recordIncident(
					`${w.bindingId}:${w.runId ?? "none"}:running_silent_probe`,
					w.bindingId,
					w.runId,
					"running_silent_probe",
					w.sourceRevision,
					`Running worker silent for ${Math.floor(w.silentForMs / 60_000)}m on reachable host.`,
				);
			}
			if (
				w.state === "settled" &&
				w.workItemOpen === true &&
				w.hasProof !== true &&
				(w.settledForMs ?? 0) >= SWEEP_POST_SETTLEMENT_PROOF_MS
			) {
				recordIncident(
					`${w.bindingId}:${w.runId ?? "none"}:settled_missing_proof`,
					w.bindingId,
					w.runId,
					"settled_missing_proof",
					w.sourceRevision,
					"Work item remains open 10m after settlement without proof.",
				);
			}
			if (w.state === "failed") {
				recordIncident(
					`${w.bindingId}:${w.runId ?? "none"}:terminal_failure`,
					w.bindingId,
					w.runId,
					"terminal_failure",
					w.sourceRevision,
					"Worker terminated with failure.",
				);
			}
		}

		const independentByRepo = new Map<
			string,
			{ readonly worker: ObservedWorker; readonly paths: Set<string> }[]
		>();
		for (const w of workers) {
			if (w.workspaceMode !== "independent" || !w.repoId) continue;
			const set = new Set<string>();
			for (const p of w.changedPaths ?? []) set.add(normalizeRepoPath(p));
			for (const r of w.renamedPaths ?? []) {
				set.add(normalizeRepoPath(r.from));
				set.add(normalizeRepoPath(r.to));
			}
			if (set.size === 0) continue;
			const list = independentByRepo.get(w.repoId) ?? [];
			list.push({ worker: w, paths: set });
			independentByRepo.set(w.repoId, list);
		}

		for (const [repoId, group] of independentByRepo.entries()) {
			for (const [i, a] of group.entries()) {
				for (const b of group.slice(i + 1)) {
					const overlapping: string[] = [];
					for (const p of a.paths) {
						if (b.paths.has(p)) overlapping.push(p);
					}
					if (overlapping.length > 0) {
						const pair = [a.worker.threadId, b.worker.threadId].sort().join("|");
						overlapping.sort();
						recordIncident(
							`overlap:${repoId}:${pair}:${overlapping.join(",")}`,
							pair,
							null,
							"workspace_overlap",
							Math.max(a.worker.sourceRevision, b.worker.sourceRevision),
							`Overlapping changed paths in ${repoId}: ${overlapping.join(", ")}`,
						);
					}
				}
			}
		}

		return {
			inspectedWorkers: workers.length,
			incidents,
			wakesTriggered: newlyAlerted.length > 0 ? 1 : 0,
			ownerNoticesTriggered: newlyAlerted.some(
				(i) => i.reason === "owner_question_link" || i.reason === "owner_question_recheck",
			)
				? 1
				: 0,
		};
	}).pipe(
		Effect.map((o) =>
			o.ok
				? o.value
				: {
						inspectedWorkers: workers.length,
						incidents: [],
						wakesTriggered: 0,
						ownerNoticesTriggered: 0,
					},
		),
	);
}

export { COMPACTION_ROLE_BUDGETS as AD10_ROLE_TOKEN_BUDGETS } from "@hudson/protocol/harness-models";

export function resolveLocalWallTimeWithDst(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timezone: string,
): { readonly instantMs: number; readonly dstCase: "normal" | "gap_shifted" | "overlap_first" } {
	const fmt = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const localParts = (ms: number) => {
		const parts = fmt.formatToParts(new Date(ms));
		const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
		return {
			year: get("year"),
			month: get("month"),
			day: get("day"),
			hour: get("hour"),
			minute: get("minute"),
		};
	};
	const utcGuess = Date.UTC(year, month - 1, day, hour, minute);
	const exactMatches: number[] = [];
	for (let deltaMin = -14 * 60; deltaMin <= 14 * 60; deltaMin += 15) {
		const probe = utcGuess + deltaMin * 60_000;
		const lp = localParts(probe);
		if (
			lp.year === year &&
			lp.month === month &&
			lp.day === day &&
			lp.hour === hour &&
			lp.minute === minute
		) {
			exactMatches.push(probe);
		}
	}
	exactMatches.sort((a, b) => a - b);
	const [firstMatch] = exactMatches;
	if (firstMatch !== undefined) {
		return {
			instantMs: firstMatch,
			dstCase: exactMatches.length >= 2 ? "overlap_first" : "normal",
		};
	}
	const targetComparable = (((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute;
	for (let deltaMin = -14 * 60; deltaMin <= 16 * 60; deltaMin += 1) {
		const probe = utcGuess + deltaMin * 60_000;
		const lp = localParts(probe);
		const comp = (((lp.year * 100 + lp.month) * 100 + lp.day) * 100 + lp.hour) * 100 + lp.minute;
		if (comp >= targetComparable) {
			return { instantMs: probe, dstCase: "gap_shifted" };
		}
	}
	return { instantMs: utcGuess, dstCase: "gap_shifted" };
}

interface WarmRefreshDecisionInput {
	readonly role: "manager" | "chief" | "staff" | "errand" | "reader";
	readonly explicitRequested: boolean;
	readonly successfulCompactionsInEpoch: number;
	readonly quietBoundaryEligible: boolean;
	readonly liveSizeTokens: number;
	readonly baselineSizeTokens: number | null;
	readonly coldSizeTokens: number | null;
	readonly cacheExpired: boolean;
	readonly deferredByActiveWork: boolean;
}

interface WarmRefreshDecision {
	readonly action: "refresh" | "defer" | "keep";
	readonly reason:
		| "deferred"
		| "explicit_refresh"
		| "four_compactions"
		| "quiet_boundary_after_compaction"
		| "quiet_boundary_double_baseline"
		| "cold_ratio"
		| "cache_expired"
		| "within_budget";
}

export function evaluateWarmContextRefresh(input: WarmRefreshDecisionInput): WarmRefreshDecision {
	const checkTrigger = (): WarmRefreshDecision["reason"] | null => {
		if (input.explicitRequested) return "explicit_refresh";
		if (input.role === "manager" || input.role === "chief") {
			if (input.successfulCompactionsInEpoch >= 4) return "four_compactions";
			if (input.quietBoundaryEligible) {
				if (input.successfulCompactionsInEpoch >= 1) return "quiet_boundary_after_compaction";
				if (
					input.baselineSizeTokens !== null &&
					input.baselineSizeTokens > 0 &&
					input.liveSizeTokens > 2 * input.baselineSizeTokens
				) {
					return "quiet_boundary_double_baseline";
				}
			}
		}
		if (input.cacheExpired) return "cache_expired";
		if (
			input.coldSizeTokens !== null &&
			input.coldSizeTokens > 0 &&
			input.liveSizeTokens > 1.25 * input.coldSizeTokens
		) {
			return "cold_ratio";
		}
		return null;
	};

	const trigger = checkTrigger();
	if (trigger === null) {
		return { action: "keep", reason: "within_budget" };
	}
	if (input.deferredByActiveWork) {
		return { action: "defer", reason: "deferred" };
	}
	return { action: "refresh", reason: trigger };
}

interface EpochPrefixState {
	readonly epoch: number;
	readonly prefixDigest: string;
	readonly successfulCompactions: number;
	readonly pendingRefreshRequest: boolean;
}

export function swapStagedContextEpoch(
	current: EpochPrefixState,
	staged: { readonly prefixBytes: Uint8Array; readonly stageSucceeded: boolean },
): EpochPrefixState {
	if (!staged.stageSucceeded) {
		return { ...current, pendingRefreshRequest: true };
	}
	return {
		epoch: current.epoch + 1,
		prefixDigest: hexEncode(sha256(staged.prefixBytes)),
		successfulCompactions: 0,
		pendingRefreshRequest: false,
	};
}

const MAX_REPORT_PROOF_ATTACHMENTS = 6;

interface ProofAttachment {
	readonly id: string;
	readonly kind: "immutable_artifact" | "live_preview";
	readonly urlOrLocator: string;
	readonly digest?: string;
	readonly caption: string;
	readonly accessibleText: string;
}

export function freezeReportAttachments(
	attachments: readonly ProofAttachment[],
): readonly ProofAttachment[] {
	if (attachments.length > MAX_REPORT_PROOF_ATTACHMENTS) {
		return attachments.slice(0, MAX_REPORT_PROOF_ATTACHMENTS);
	}
	return [...attachments];
}

export function computeProtectedArtifactGcCandidates(input: {
	readonly allDigests: readonly string[];
	readonly activeImportDigests: ReadonlySet<string>;
	readonly retainedVersionDigests: ReadonlySet<string>;
	readonly reportPinnedDigests: ReadonlySet<string>;
	readonly backupRestorePinnedDigests: ReadonlySet<string>;
}): readonly string[] {
	return input.allDigests.filter(
		(d) =>
			!input.activeImportDigests.has(d) &&
			!input.retainedVersionDigests.has(d) &&
			!input.reportPinnedDigests.has(d) &&
			!input.backupRestorePinnedDigests.has(d),
	);
}

export const LIVING_DOC_PAGE_MAX_BYTES = 64 * 1024;

export function writeLivingDocument(
	conn: SqliteConnection,
	input: {
		readonly documentId: string;
		readonly title: string;
		readonly mediaType: string;
		readonly source: string;
		readonly audience: readonly string[];
		readonly expectedVersion: number;
		readonly content: Uint8Array;
		readonly changelog: string;
		readonly requestId: string;
		readonly nowMs: number;
	},
): Effect.Effect<
	{
		readonly documentId: string;
		readonly version: number;
		readonly digest: string;
		readonly sizeBytes: number;
	},
	ProjectStorageError | RefusalSignal
> {
	return runSyncSavepointOutcome(conn, "plan065_doc_write", (tx) => {
		assertProjectHomeWritableSync(tx);
		return writeLivingDocumentSync(tx, input);
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}
export function writeLivingDocumentSync(
	tx: SqliteSyncTx,
	input: Parameters<typeof writeLivingDocument>[1],
) {
	const ownedContent = toOwnedBytes(input.content);
	const digest = hexEncode(sha256(ownedContent));
	const existing = tx.get<{ readonly version: number }>(
		"SELECT version FROM living_documents WHERE id = ?",
		input.documentId,
	);
	const currentVersion = existing?.version ?? 0;
	if (currentVersion !== input.expectedVersion) {
		throw new RefusalSignal("stale_version", {
			current: { documentId: input.documentId, version: currentVersion },
		});
	}
	const nextVersion = currentVersion + 1;
	if (existing) {
		tx.run(
			`UPDATE living_documents
				 SET title = ?, media_type = ?, source = ?, audience_json = ?,
					 version = ?, digest = ?, size_bytes = ?, content = ?, updated_at = ?
				 WHERE id = ?`,
			input.title,
			input.mediaType,
			input.source,
			canonicalJson(input.audience),
			nextVersion,
			digest,
			ownedContent.byteLength,
			ownedContent,
			input.nowMs,
			input.documentId,
		);
	} else {
		tx.run(
			`INSERT INTO living_documents(
					id, title, media_type, source, audience_json, version, digest, size_bytes, content, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
			input.documentId,
			input.title,
			input.mediaType,
			input.source,
			canonicalJson(input.audience),
			digest,
			ownedContent.byteLength,
			ownedContent,
			input.nowMs,
			input.nowMs,
		);
	}
	tx.run(
		`INSERT INTO living_document_versions(
				document_id, version, digest, size_bytes, changelog, content, request_id, created_at
			) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
		input.documentId,
		nextVersion,
		digest,
		ownedContent.byteLength,
		input.changelog,
		ownedContent,
		input.requestId,
		input.nowMs,
	);
	return {
		documentId: input.documentId,
		version: nextVersion,
		digest,
		sizeBytes: ownedContent.byteLength,
	};
}

export function readLivingDocumentTextPage(
	conn: SqliteConnection,
	input: {
		readonly documentId: string;
		readonly expectedVersion?: number;
		readonly byteOffset?: number;
		readonly maxBytes?: number;
	},
): Effect.Effect<
	{
		readonly documentId: string;
		readonly version: number;
		readonly digest: string;
		readonly text: string;
		readonly byteOffset: number;
		readonly nextByteOffset: number | null;
		readonly totalBytes: number;
	},
	ProjectStorageError | StoreError | RefusalSignal
> {
	return conn
		.readQueryOnly((tx) => {
			const row = tx.get<{
				readonly id: string;
				readonly version: number;
				readonly digest: string;
				readonly size_bytes: number;
				readonly content: Uint8Array;
			}>(
				"SELECT id, version, digest, size_bytes, content FROM living_documents WHERE id = ?",
				input.documentId,
			);
			if (!row) return { ok: false as const, refusal: new RefusalSignal("not_found") };
			if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
				return {
					ok: false as const,
					refusal: new RefusalSignal("stale_version", {
						current: { documentId: row.id, version: row.version },
					}),
				};
			}
			const bytes = new Uint8Array(row.content);
			const start = Math.max(0, Math.min(bytes.byteLength, input.byteOffset ?? 0));
			const pageLimit = Math.min(
				LIVING_DOC_PAGE_MAX_BYTES,
				Math.max(16, input.maxBytes ?? LIVING_DOC_PAGE_MAX_BYTES),
			);
			let end = Math.min(bytes.byteLength, start + pageLimit);
			// invariant(Plan 065): never split a multi-byte UTF-8 sequence across page boundaries.
			while (end > start && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
				end -= 1;
			}
			const text = new TextDecoder().decode(bytes.slice(start, end));
			return {
				ok: true as const,
				value: {
					documentId: row.id,
					version: row.version,
					digest: row.digest,
					text,
					byteOffset: start,
					nextByteOffset: end < bytes.byteLength ? end : null,
					totalBytes: bytes.byteLength,
				},
			};
		})
		.pipe(Effect.flatMap((res) => (res.ok ? Effect.succeed(res.value) : Effect.fail(res.refusal))));
}

interface EventSpawnRule {
	readonly ruleId: string;
	readonly revision: number;
	readonly kind: "spawn_thread" | "spawn_errand" | string;
	readonly minSeverity: number;
	readonly cooldownMs: number;
	readonly maxActive: number;
}

interface EventSpawnDecision {
	readonly action:
		| "spawn"
		| "cooldown"
		| "queued_concurrency"
		| "skipped_unknown_variant"
		| "ignored_severity";
	readonly occurrenceId?: string;
}

export function evaluateEventSpawnRule(input: {
	readonly rule: EventSpawnRule;
	readonly groupId: string;
	readonly previousSeverity: number;
	readonly newSeverity: number;
	readonly activeCountForRule: number;
	readonly lastSpawnAtForFingerprint: number | null;
	readonly nowMs: number;
}): EventSpawnDecision {
	if (input.rule.kind !== "spawn_thread" && input.rule.kind !== "spawn_errand") {
		return { action: "skipped_unknown_variant" };
	}
	const isUpwardTransition =
		input.newSeverity >= input.rule.minSeverity && input.newSeverity > input.previousSeverity;
	if (!isUpwardTransition) {
		return { action: "ignored_severity" };
	}
	if (
		input.lastSpawnAtForFingerprint !== null &&
		input.nowMs - input.lastSpawnAtForFingerprint < input.rule.cooldownMs
	) {
		return { action: "cooldown" };
	}
	if (input.activeCountForRule >= input.rule.maxActive) {
		return { action: "queued_concurrency" };
	}
	const occurrenceId = `occ_${derivedKey(
		"hudson/plan065/occurrence/v1",
		input.rule.ruleId,
		String(input.rule.revision),
		input.groupId,
		`${input.previousSeverity}->${input.newSeverity}`,
	)}`;
	return { action: "spawn", occurrenceId };
}

interface SorSyncOutcome {
	readonly action: "applied" | "echo_suppressed" | "conflict_recorded" | "export_blocked_private";
	readonly conflict?: { readonly local: unknown; readonly remote: unknown };
}

export function evaluateSorSync(input: {
	readonly mode: "mirror" | "external_authoritative";
	readonly direction: "inbound" | "outbound";
	readonly isPrivateDerived?: boolean;
	readonly explicitOwnerExport?: boolean;
	readonly lastOriginNonce?: string;
	readonly incomingOriginNonce?: string;
	readonly baseLocalVersion: number;
	readonly currentLocalVersion: number;
	readonly localContent: unknown;
	readonly remoteContent: unknown;
}): SorSyncOutcome {
	if (
		input.direction === "outbound" &&
		input.isPrivateDerived === true &&
		input.explicitOwnerExport !== true
	) {
		return { action: "export_blocked_private" };
	}
	if (
		input.direction === "inbound" &&
		input.lastOriginNonce !== undefined &&
		input.incomingOriginNonce === input.lastOriginNonce
	) {
		return { action: "echo_suppressed" };
	}
	if (
		input.mode === "external_authoritative" &&
		input.direction === "inbound" &&
		input.currentLocalVersion !== input.baseLocalVersion
	) {
		return {
			action: "conflict_recorded",
			conflict: { local: input.localContent, remote: input.remoteContent },
		};
	}
	return { action: "applied" };
}

interface UnifiedRoomSnapshot {
	readonly projectId: string;
	readonly name: string;
	readonly goal: string;
	readonly zeroStaff: boolean;
	readonly foldedAttention: readonly {
		readonly sourceKey: string;
		readonly kind: "decision" | "question" | "handoff" | "review";
		readonly count: number;
		readonly latestId: string;
	}[];
	readonly roster: readonly {
		readonly id: string;
		readonly kind: "formal_seat" | "adopted" | "spawned";
		readonly state: string;
		readonly hostAvailable: boolean;
	}[];
	readonly nextFocusTarget: "next_question" | "composer";
}

export function buildUnifiedProjectRoom(input: {
	readonly projectId: string;
	readonly name: string;
	readonly goal?: string;
	readonly formalSeats: readonly {
		readonly id: string;
		readonly state: string;
		readonly hostAvailable: boolean;
	}[];
	readonly affiliatedWorkers: readonly {
		readonly id: string;
		readonly kind: "adopted" | "spawned";
		readonly state: string;
		readonly hostAvailable: boolean;
	}[];
	readonly openAttention: readonly {
		readonly id: string;
		readonly sourceKey: string;
		readonly kind: "decision" | "question" | "handoff" | "review";
		readonly managerResolvable?: boolean;
	}[];
	readonly resolvedAttentionId?: string;
}): UnifiedRoomSnapshot {
	const goal = (input.goal ?? "").trim() || `Deliver ${input.name.trim()}`;
	const remaining = input.openAttention.filter(
		(a) => a.id !== input.resolvedAttentionId && a.managerResolvable !== true,
	);
	const foldedMap = new Map<
		string,
		{
			readonly sourceKey: string;
			readonly kind: "decision" | "question" | "handoff" | "review";
			count: number;
			latestId: string;
		}
	>();
	for (const item of remaining) {
		const existing = foldedMap.get(item.sourceKey);
		if (existing) {
			existing.count += 1;
			existing.latestId = item.id;
		} else {
			foldedMap.set(item.sourceKey, {
				sourceKey: item.sourceKey,
				kind: item.kind,
				count: 1,
				latestId: item.id,
			});
		}
	}
	const roster = [
		...input.formalSeats.map((s) => ({
			id: s.id,
			kind: "formal_seat" as const,
			state: s.state,
			hostAvailable: s.hostAvailable,
		})),
		...input.affiliatedWorkers.map((w) => ({
			id: w.id,
			kind: w.kind,
			state: w.state,
			hostAvailable: w.hostAvailable,
		})),
	];
	const foldedAttention = [...foldedMap.values()];
	return {
		projectId: input.projectId,
		name: input.name.trim(),
		goal,
		zeroStaff: input.formalSeats.length === 0,
		foldedAttention,
		roster,
		nextFocusTarget: foldedAttention.length > 0 ? "next_question" : "composer",
	};
}
