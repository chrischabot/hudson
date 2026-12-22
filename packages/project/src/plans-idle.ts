import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { openOrFoldDecisionSync } from "./decisions.ts";
import { routeMemberObservation } from "./mission-sweeps.ts";

const IDLE_WORKER_NUDGE_LIMIT = 3;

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

type SweepIncidentReason =
	| "owner_question_link"
	| "owner_question_recheck"
	| "running_silent_probe"
	| "settled_missing_proof"
	| "terminal_failure"
	| "workspace_overlap"
	| "worker_premature_idle";

export interface SweepIncident {
	readonly incidentKey: string;
	readonly reason: SweepIncidentReason;
	readonly bindingId: string;
	readonly detail: string;
}

export interface CoordinatorSweepResult {
	readonly inspectedWorkers: number;
	readonly incidents: readonly SweepIncident[];
	readonly wakesTriggered: number;
	readonly ownerNoticesTriggered: number;
}

export type RecordSweepIncidentFn = (
	key: string,
	bindingId: string,
	runId: string | null,
	reason: SweepIncidentReason,
	sourceRevision: number,
	detail: string,
	options?: { readonly forceAlert?: boolean; readonly routeKey?: string },
) => void;

const MULTI_SLASH_RE = /\/+/gu;

function normalizeRepoPath(p: string): string {
	const slashed = p.replaceAll("\\", "/").replace(MULTI_SLASH_RE, "/");
	return slashed.startsWith("./") ? slashed.slice(2) : slashed;
}

export function resolvePrematureIdleIncident(
	tx: SqliteSyncTx,
	worker: ObservedWorker,
	nowMs: number,
): void {
	const key = `${worker.bindingId}:${worker.runId ?? "none"}:worker_premature_idle`;
	tx.run(
		"UPDATE coordinator_incidents SET state = 'resolved', updated_at = ? WHERE incident_key = ? AND state = 'open'",
		nowMs,
		key,
	);
}

function escalateIdleBlocker(tx: SqliteSyncTx, worker: ObservedWorker, nowMs: number): void {
	if (!worker.missionId || worker.generation === undefined) return;
	const mission = tx.get<{ readonly mission_thread_id: string }>(
		"SELECT mission_thread_id FROM missions WHERE id = ? AND generation = ? AND current = 1",
		worker.missionId,
		worker.generation,
	);
	if (!mission) return;
	const scopeRow = tx.get<{ readonly value: string }>(
		"SELECT value FROM schema_meta WHERE key = 'scope_id'",
	);
	const scope = scopeRow?.value;
	if (!scope) return;
	const hasDecisions =
		tx.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'decisions'") !== undefined;
	if (!hasDecisions) return;
	openOrFoldDecisionSync(tx, {
		scope,
		id: `dec_idle_${worker.threadId}_${worker.runId ?? "none"}`,
		askerId: mission.mission_thread_id,
		foldKey: `idle_blocker:${worker.threadId}:${worker.runId ?? "none"}`,
		authority: "owner",
		question: `Worker ${worker.threadId} exited prematurely idle after ${IDLE_WORKER_NUDGE_LIMIT} nudges. How should this work proceed?`,
		options: ["Nudge worker again", "Reassign work", "Cancel worker"],
		recommendation: "Reassign work",
		nowMs,
	});
}

export function handlePrematureIdleWorker(
	tx: SqliteSyncTx,
	worker: ObservedWorker,
	nowMs: number,
	recordIncident: RecordSweepIncidentFn,
): void {
	if (worker.runId === null) {
		resolvePrematureIdleIncident(tx, worker, nowMs);
		return;
	}
	const key = `${worker.bindingId}:${worker.runId}:worker_premature_idle`;
	const existing = tx.get<{ readonly count: number; readonly state: string }>(
		"SELECT count, state FROM coordinator_incidents WHERE incident_key = ?",
		key,
	);
	const nextNudge = existing && existing.state === "open" ? existing.count + 1 : 1;
	if (nextNudge <= IDLE_WORKER_NUDGE_LIMIT) {
		recordIncident(
			key,
			worker.bindingId,
			worker.runId,
			"worker_premature_idle",
			worker.sourceRevision,
			`Worker exited prematurely idle without settling (nudge ${nextNudge}/${IDLE_WORKER_NUDGE_LIMIT}).`,
			{ forceAlert: true, routeKey: `${key}:nudge:${nextNudge}` },
		);
		return;
	}
	const firstEscalation = nextNudge === IDLE_WORKER_NUDGE_LIMIT + 1;
	recordIncident(
		key,
		worker.bindingId,
		worker.runId,
		"worker_premature_idle",
		worker.sourceRevision,
		`Worker remained prematurely idle after ${IDLE_WORKER_NUDGE_LIMIT} nudges; blocker escalated.`,
		{ forceAlert: firstEscalation, routeKey: `${key}:blocker` },
	);
	if (firstEscalation) {
		if (worker.runId) {
			routeMemberObservation(
				tx,
				worker.threadId,
				worker.runId,
				worker.hostId,
				worker.epoch,
				worker.missionId,
				worker.generation,
				`${key}:blocker`,
				"worker_premature_idle_blocker",
				worker.sourceRevision,
				`Worker ${worker.threadId} remained idle after ${IDLE_WORKER_NUDGE_LIMIT} nudges.`,
				nowMs,
			);
		}
		escalateIdleBlocker(tx, worker, nowMs);
	}
}

export function collectWorkspaceOverlapIncidents(
	workers: readonly ObservedWorker[],
	recordIncident: RecordSweepIncidentFn,
): void {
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
}
