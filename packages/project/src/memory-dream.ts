import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import {
	bumpScopeVersionSync,
	hashNormalized,
	indexMemoryEntryFtsSync,
	type MemoryEntryRecord,
	recompileWikiPageSync,
} from "./memory.ts";
import {
	buildConsolidationPacket,
	buildDreamThreadSlice,
	bumpForgetGenerationDbEffect,
	commitDreamBaselineEffect,
	commitDreamTickResultEffect,
	DREAM_ANALYSIS_TIMEOUT_MS,
	DREAM_ANALYST_CONCURRENCY,
	DREAM_INSPECT_BATCH_SIZE,
	DREAM_MAX_THREADS_PER_PASS,
	DREAM_SLICE_MAX_BYTES,
	DREAM_SLICE_MAX_ITEMS,
	type DreamAnalystRunner,
	type DreamCandidateThread,
	type DreamCursorRow,
	type DreamScheduleStateRow,
	type DreamThreadSlice,
	isDreamSlotDue,
	loadDreamCursorsMapEffect,
	type RawDreamSliceEntry,
	readDreamScheduleStateEffect,
	runParallelToollessAnalysts,
	selectPrioritizedDreamCandidates,
	type VerifiedDreamThreadFindings,
} from "./memory-dream-analysts.ts";
import { refreshMemoryMirrors } from "./memory-mirror.ts";
import { forgottenSpans } from "./memory-origins.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	ProjectStorageError,
	persistDeletionWatermark,
	rebuildMemoryFtsSync,
	scrubSqliteDeletedBytesSync,
} from "./storage.ts";

const DEFAULT_STALE_UNCITED_DAYS = 90;
const DEFAULT_STALE_UNCHANGED_DAYS = 180;
export const MEMORY_UNDO_WINDOW_MS = 30 * 86_400_000;
const CROSS_PROJECT_PREF_CONFIDENCE_MIN = 0.7;

const DAY_MS = 86_400_000;

export function maxDreamRetirements(activeCount: number): number {
	if (activeCount <= 0) return 0;
	return Math.max(2, Math.ceil(activeCount * 0.25));
}

export function ageHomeMemory(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly passId: string;
		readonly nowMs: number;
		readonly staleUncitedDays?: number;
		readonly staleUnchangedDays?: number;
	},
) {
	const uncitedCutoff =
		input.nowMs - (input.staleUncitedDays ?? DEFAULT_STALE_UNCITED_DAYS) * DAY_MS;
	const unchangedCutoff =
		input.nowMs - (input.staleUnchangedDays ?? DEFAULT_STALE_UNCHANGED_DAYS) * DAY_MS;

	assertProjectHomeWritableSync(tx);
	const active = tx.all<MemoryEntryRecord>(
		"SELECT * FROM mem_entry WHERE scope = ? AND status = 'active' ORDER BY updated_at ASC, id ASC",
		input.scope,
	);
	const cap = maxDreamRetirements(active.length);
	let skippedProtectedCount = 0;
	const retiredIds: string[] = [];
	const reviewIds: string[] = [];

	for (const entry of active) {
		if (entry.pinned === 1 || entry.authority === "owner") {
			skippedProtectedCount += 1;
			continue;
		}
		const lastTouch = Math.max(entry.last_used_at ?? 0, entry.updated_at);
		const isUncitedStale = entry.cite_count === 0 && lastTouch <= uncitedCutoff;
		const isUnchangedStale = entry.updated_at <= unchangedCutoff;
		if (
			(isUnchangedStale || isUncitedStale) &&
			(lastTouch > uncitedCutoff || entry.use_count >= 2 || entry.cite_count > 0)
		) {
			reviewIds.push(entry.id);
			continue;
		}
		if (retiredIds.length >= cap || (!isUncitedStale && !isUnchangedStale)) continue;

		tx.run(
			"UPDATE mem_entry SET status='retired',revision=revision+1,updated_at=? WHERE id=?",
			input.nowMs,
			entry.id,
		);
		const updated = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", entry.id);
		if (!updated) throw new Error(`Missing retired mem_entry row '${entry.id}'.`);
		indexMemoryEntryFtsSync(tx, updated);
		tx.run(
			"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) SELECT id,revision,audience,source_spans FROM mem_entry WHERE id=?",
			updated.id,
		);
		tx.run(
			"INSERT INTO mem_undo_delta(scope,pass_id,entry_id,op,before_json,after_json,forgotten,created_at) VALUES(?,?,?,'dream_retire',?,?,0,?)",
			input.scope,
			input.passId,
			entry.id,
			canonicalJson(entry),
			canonicalJson(updated),
			input.nowMs,
		);
		if (updated.page_id) recompileWikiPageSync(tx, updated.page_id, input.nowMs);
		retiredIds.push(entry.id);
	}
	if (retiredIds.length > 0) bumpScopeVersionSync(tx, input.scope, input.nowMs, true);
	return { passId: input.passId, retiredIds, reviewIds, skippedProtectedCount, cap };
}

interface CrossProjectPreferenceCandidate {
	readonly projectId: string;
	readonly subject: string;
	readonly text: string;
	readonly confidence: number;
}

interface PromotedPreference {
	readonly subject: string;
	readonly text: string;
	readonly projects: readonly string[];
	readonly minConfidence: number;
}

export function detectCrossProjectPreferences(
	candidates: readonly CrossProjectPreferenceCandidate[],
): readonly PromotedPreference[] {
	const eligible = candidates.filter((c) => c.confidence >= CROSS_PROJECT_PREF_CONFIDENCE_MIN);
	const byKey = new Map<string, CrossProjectPreferenceCandidate[]>();
	for (const c of eligible) {
		const key = c.subject.trim().toLowerCase();
		const list = byKey.get(key) ?? [];
		list.push(c);
		byKey.set(key, list);
	}
	const promoted: PromotedPreference[] = [];
	for (const group of byKey.values()) {
		const projects = [...new Set(group.map((g) => g.projectId))].sort();
		const [first] = group;
		if (!first || projects.length < 2) continue;
		if (
			group.some(
				(claim) => claim.text.trim().normalize("NFC") !== first.text.trim().normalize("NFC"),
			)
		)
			continue;
		const minConfidence = group.reduce((m, g) => Math.min(m, g.confidence), 1);
		promoted.push({ subject: first.subject, text: first.text, projects, minConfidence });
	}
	return promoted;
}

function redactMemoryEntry(
	tx: SqliteSyncTx,
	input: { scope: string; entryId: string; nowMs: number },
) {
	assertProjectHomeWritableSync(tx);
	const entry = tx.get<MemoryEntryRecord>(
		"SELECT * FROM mem_entry WHERE id = ? AND scope = ?",
		input.entryId,
		input.scope,
	);
	if (!entry) throw new RefusalSignal("not_found");

	const watermark = Math.max(
		input.nowMs,
		(tx.get<{ ms: number }>(
			"SELECT coalesce(max(forgotten_ms),0) AS ms FROM mem_source_tombstones WHERE source_home=?",
			input.scope,
		)?.ms ?? 0) + 1,
	);
	tx.run(
		"INSERT OR IGNORE INTO mem_source_tombstones SELECT json_extract(s.value,'$.sourceHome'),json_extract(s.value,'$.threadId'),json_extract(s.value,'$.entryId'),json_extract(s.value,'$.entryDigest'),json_extract(s.value,'$.start'),json_extract(s.value,'$.end'),?,? FROM mem_revision_sources r,json_each(r.source_spans) s WHERE r.entry_id=?",
		entry.id,
		watermark,
		entry.id,
	);
	tx.run(
		"INSERT OR IGNORE INTO mem_source_tombstones SELECT ?,source_thread_id,CAST(source_entry_id AS INTEGER),'unknown',0,9007199254740991,?,? FROM mem_lineage WHERE entry_id=? AND source_thread_id IS NOT NULL AND CAST(source_entry_id AS INTEGER)>0 AND NOT EXISTS(SELECT 1 FROM mem_revision_sources r,json_each(r.source_spans) s WHERE r.entry_id=? AND json_extract(s.value,'$.threadId')=source_thread_id AND json_extract(s.value,'$.entryId')=CAST(source_entry_id AS INTEGER))",
		entry.scope,
		entry.id,
		watermark,
		entry.id,
		entry.id,
	);
	tx.run(
		`UPDATE strategic_fact_candidates SET disposition='forgotten',quote='',updated_ms=?,revision=revision+1 WHERE disposition<>'forgotten' AND (entry_id=? OR ${forgottenSpans("source_spans")})`,
		input.nowMs,
		entry.id,
	);
	const affectedPageIds = new Set<string>();
	if (entry.page_id) affectedPageIds.add(entry.page_id);
	if (entry.slug) {
		for (const p of tx.all<{ readonly id: string }>(
			"SELECT id FROM mem_page WHERE scope=? AND slug=? AND privacy=?",
			entry.scope,
			entry.slug,
			entry.privacy,
		))
			affectedPageIds.add(p.id);
	}
	const exclusionId = `mx_${derivedKey("hudson/memory/exclusion/v1", input.scope, entry.id)}`;
	tx.run(
		"INSERT OR IGNORE INTO mem_exclusion(id,scope,entry_id,subject_hash,text_hash,source_ref,forgotten_at) VALUES(?,?,?,?,?,?,?)",
		exclusionId,
		input.scope,
		entry.id,
		hashNormalized(entry.subject),
		hashNormalized(entry.text),
		entry.source_ref,
		input.nowMs,
	);
	tx.run(
		"UPDATE mem_entry SET status='forgotten',subject='[FORGOTTEN]',text='[FORGOTTEN]',why=NULL,tags='[]',slug=NULL,page_id=NULL,conflict_note=NULL,source_ref=NULL,revision=revision+1,updated_at=? WHERE id=?",
		input.nowMs,
		entry.id,
	);
	tx.run("DELETE FROM mem_entry_fts WHERE entry_id = ?", entry.id);
	tx.run("DELETE FROM mem_entry_fts_trigram WHERE entry_id = ?", entry.id);
	for (const pageId of affectedPageIds) recompileWikiPageSync(tx, pageId, input.nowMs);
	tx.run("UPDATE mem_lineage SET quote = NULL WHERE entry_id = ?", entry.id);

	// invariant(AD-29/Forget): redact all preimages in mem_undo_delta and mark forgotten=1 so undo can never resurrect forgotten data.
	const deltaUpdate = tx.run(
		"UPDATE mem_undo_delta SET before_json = NULL, after_json = NULL, forgotten = 1 WHERE entry_id = ?",
		entry.id,
	);
	return { entryId: entry.id, exclusionId, redactedDeltas: deltaUpdate.changes };
}
const activeForgetHooks = new Set<WeakRef<(scope?: string) => void>>();

function notifyActiveDreamForget(scope?: string): void {
	for (const ref of activeForgetHooks) {
		const fn = ref.deref();
		if (fn) fn(scope);
		else activeForgetHooks.delete(ref);
	}
}

export function forgetMemorySync(
	tx: SqliteSyncTx,
	input: { scope: string; entryId: string; nowMs: number },
) {
	const root = redactMemoryEntry(tx, input);
	let redactedDeltas = root.redactedDeltas;
	for (;;) {
		const related = tx.get<{ id: string }>(
			`SELECT e.id FROM mem_entry e JOIN mem_revision_sources r ON r.entry_id=e.id WHERE e.scope=? AND e.status<>'forgotten' AND ${forgottenSpans("r.source_spans")} LIMIT 1`,
			input.scope,
		);
		if (!related) break;
		redactedDeltas += redactMemoryEntry(tx, { ...input, entryId: related.id }).redactedDeltas;
	}
	rebuildMemoryFtsSync((sql) => tx.exec(sql));
	bumpScopeVersionSync(tx, input.scope, input.nowMs, true);
	if (tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dream_schedule_state'")) {
		tx.run(
			"INSERT INTO dream_schedule_state(scope,baseline_set,last_run_slot_ms,next_due_ms,forget_generation,updated_ms) VALUES(?,0,NULL,?,1,?) ON CONFLICT(scope) DO UPDATE SET forget_generation=dream_schedule_state.forget_generation+1,updated_ms=excluded.updated_ms",
			input.scope,
			input.nowMs,
			input.nowMs,
		);
	}
	notifyActiveDreamForget(input.scope);
	return { ...root, redactedDeltas };
}
interface UndoDelta {
	seq: number;
	entry_id: string;
	before_json: string | null;
	after_json: string | null;
	forgotten: number;
}
function undoEligibility(
	tx: SqliteReadSyncTx,
	row: UndoDelta,
	current: Pick<MemoryEntryRecord, "revision" | "status" | "source_spans"> | undefined,
	chainRevision?: number,
) {
	if (row.forgotten === 1 || current?.status === "forgotten") return "forgotten";
	if (
		current &&
		row.after_json !== null &&
		(chainRevision ??
			tx.get<{ previous: number }>(
				"SELECT json_extract(before_json,'$.revision') AS previous FROM mem_undo_delta WHERE entry_id=? AND reverted_at_revision=?",
				row.entry_id,
				current.revision,
			)?.previous ??
			current.revision) !== JSON.parse(row.after_json).revision
	)
		return "conflict";
	if (
		row.before_json !== null &&
		tx.get(
			`SELECT 1 WHERE ${forgottenSpans("?")}`,
			JSON.parse(row.before_json).source_spans ?? current?.source_spans ?? "[]",
		)
	)
		return "forgotten";
	return "eligible";
}
export function latestMemoryUndo(
	tx: SqliteReadSyncTx,
	scope: string,
	entry: Pick<MemoryEntryRecord, "id" | "revision" | "status" | "source_spans">,
	now: number,
) {
	const delta = tx.get<UndoDelta>(
		"SELECT seq,entry_id,before_json,after_json,forgotten FROM mem_undo_delta WHERE scope=? AND entry_id=? AND reverted_at_revision IS NULL AND created_at>=? ORDER BY seq DESC LIMIT 1",
		scope,
		entry.id,
		now - MEMORY_UNDO_WINDOW_MS,
	);
	return !!delta && undoEligibility(tx, delta, entry) === "eligible";
}

export function undoHomeMemory(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly passId?: string;
		readonly maxSteps?: number;
		readonly nowMs: number;
	},
) {
	assertProjectHomeWritableSync(tx);
	const rows = tx.all<UndoDelta>(
		"SELECT seq,entry_id,before_json,after_json,forgotten FROM mem_undo_delta WHERE scope=? AND reverted_at_revision IS NULL AND (? IS NULL OR pass_id=?) AND created_at>=? ORDER BY seq DESC LIMIT ?",
		input.scope,
		input.passId ?? null,
		input.passId ?? null,
		input.nowMs - MEMORY_UNDO_WINDOW_MS,
		input.passId ? -1 : (input.maxSteps ?? 10),
	);

	const undoneSeqs: number[] = [];
	const skippedForgottenSeqs: number[] = [];
	let stoppedByConcurrentWrite = false;

	const revertedRevision = new Map<string, number>();
	for (const row of rows) {
		const current = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", row.entry_id);
		const eligible = undoEligibility(tx, row, current, revertedRevision.get(row.entry_id));
		if (eligible === "forgotten") {
			skippedForgottenSeqs.push(row.seq);
			continue;
		}
		if (eligible === "conflict") {
			stoppedByConcurrentWrite = true;
			break;
		}
		if (row.before_json === null) {
			tx.run(
				"UPDATE mem_entry SET status='retired',revision=revision+1,updated_at=? WHERE id=?",
				input.nowMs,
				row.entry_id,
			);
		} else {
			const before = JSON.parse(row.before_json) as MemoryEntryRecord;
			revertedRevision.set(row.entry_id, before.revision);
			const fields =
				"category,legacy_category,subject,text,why,tags,slug,page_id,privacy,authority,status,pinned,valid_until,conflict_note,source_ref".split(
					",",
				) as readonly (keyof MemoryEntryRecord)[];
			tx.run(
				`UPDATE mem_entry SET ${fields.map((field) => `${field}=?`).join(",")},audience=?,source_spans=?,revision=revision+1,updated_at=? WHERE scope=? AND id=?`,
				...fields.map((field) => before[field]),
				before.audience ?? current?.audience ?? '["owner"]',
				before.source_spans ?? current?.source_spans ?? "[]",
				input.nowMs,
				input.scope,
				row.entry_id,
			);
		}
		const restored = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", row.entry_id);
		if (!restored) throw new Error(`Missing restored mem_entry row '${row.entry_id}'.`);
		tx.run(
			"UPDATE mem_undo_delta SET reverted_at_revision=? WHERE seq=?",
			restored.revision,
			row.seq,
		);
		indexMemoryEntryFtsSync(tx, restored);
		for (const page of new Set([current?.page_id, restored.page_id]))
			if (page) recompileWikiPageSync(tx, page, input.nowMs);
		tx.run(
			"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) SELECT id,revision,audience,source_spans FROM mem_entry WHERE id=?",
			restored.id,
		);
		undoneSeqs.push(row.seq);
	}
	if (undoneSeqs.length > 0) bumpScopeVersionSync(tx, input.scope, input.nowMs, true);
	return { undoneSeqs, skippedForgottenSeqs, stoppedByConcurrentWrite };
}

export function finishMemoryForget(conn: SqliteConnection, scope?: string) {
	const failed = (error: unknown) =>
		new ProjectStorageError({
			code: "savepoint_failed",
			message: error instanceof Error ? error.message : String(error),
			path: conn.path,
		});
	return Effect.gen(function* () {
		// invariant(AD-29/Forget): run VACUUM and WAL truncate outside the savepoint transaction so zero raw forgotten bytes remain on disk.
		yield* conn.writeImmediate(() => persistDeletionWatermark(conn)).pipe(Effect.mapError(failed));
		yield* Effect.try({ try: () => scrubSqliteDeletedBytesSync(conn.rawDatabase), catch: failed });
		yield* refreshMemoryMirrors(conn, yield* Clock.currentTimeMillis);
		if (conn.path !== ":memory:") {
			const cp = yield* conn.checkpoint("TRUNCATE").pipe(Effect.mapError(failed));
			// invariant(AD-29/Forget): refuse to claim forgotten bytes were scrubbed when an active reader blocked WAL truncation.
			if (cp.busy !== 0 || cp.log !== cp.checkpointed)
				return yield* Effect.fail(
					failed(
						`Hard-forget WAL truncate blocked by active reader (busy=${cp.busy}, log=${cp.log}, checkpointed=${cp.checkpointed}).`,
					),
				);
		}
		return yield* conn
			.readQueryOnly((tx) =>
				tx.all<{ mirrorRoot: string; relPath: string; diskDigest: string }>(
					"SELECT mirror_root AS mirrorRoot,rel_path AS relPath,disk_digest AS diskDigest FROM mirror_redactions WHERE scope=? ORDER BY mirror_root,rel_path",
					scope ?? "",
				),
			)
			.pipe(Effect.mapError(failed));
	});
}

export interface DreamTickInput {
	readonly scope: string;
	readonly hostId: string;
	readonly timezoneOffsetMinutes?: number;
	readonly force?: boolean;
	readonly maxThreads?: number;
	readonly concurrency?: number;
	readonly timeoutMs?: number;
	readonly isEnabled: () => Effect.Effect<boolean>;
	readonly listCandidates: (
		batchOffset: number,
		batchSize: number,
	) => Effect.Effect<readonly DreamCandidateThread[]>;
	readonly loadEntries: (
		threadId: string,
		afterSeq: number,
		maxSeq: number,
		limit: number,
	) => Effect.Effect<readonly RawDreamSliceEntry[]>;
	readonly isStillReadable?: (threadId: string) => Effect.Effect<boolean>;
	readonly runAnalyst: DreamAnalystRunner;
	readonly consolidate?: (
		packet: ReturnType<typeof buildConsolidationPacket>,
		findings: readonly VerifiedDreamThreadFindings[],
	) => Effect.Effect<void, { readonly message: string } | Error>;
}

export interface DreamTickReport {
	readonly scope: string;
	readonly phase: "skipped_disabled" | "skipped_not_due" | "baseline" | "completed" | "aborted";
	readonly baselineSet: boolean;
	readonly forgetGeneration: number;
	readonly abortedByForgetFence: boolean;
	readonly nextDueMs: number;
	readonly slicesPlanned: number;
	readonly findingsCount: number;
	readonly droppedUncitedCount: number;
	readonly consolidationMode?: "full" | "outline";
	readonly cursorUpdates: readonly { readonly threadId: string; readonly lastSeq: number }[];
}

export interface DreamCoordinatorService {
	readonly notifyForget: (scope?: string) => Effect.Effect<number>;
	readonly forgetGeneration: () => Effect.Effect<number>;
	readonly pendingFindings: () => Effect.Effect<readonly VerifiedDreamThreadFindings[]>;
	readonly lastReport: () => Effect.Effect<DreamTickReport | undefined>;
	readonly getCursor: (
		scope: string,
		threadId: string,
	) => Effect.Effect<DreamCursorRow | undefined>;
	readonly runDreamTick: (input: DreamTickInput) => Effect.Effect<DreamTickReport>;
}
export class DreamCoordinator extends Context.Service<DreamCoordinator, DreamCoordinatorService>()(
	"@hudson/project/DreamCoordinator",
) {}

export function makeDreamCoordinator(
	connection?: SqliteConnection,
): Effect.Effect<DreamCoordinatorService> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make<{
			readonly forgetGeneration: number;
			readonly pendingFindings: readonly VerifiedDreamThreadFindings[];
			readonly lastReport: DreamTickReport | undefined;
		}>({ forgetGeneration: 0, pendingFindings: [], lastReport: undefined });
		const memSchedules = new Map<string, DreamScheduleStateRow>();
		const memCursors = new Map<string, Map<string, DreamCursorRow>>();
		const onForgetHook = (forScope?: string) =>
			Effect.runSync(
				Ref.update(stateRef, (p) =>
					!forScope || !connection || memSchedules.has(forScope)
						? { ...p, forgetGeneration: p.forgetGeneration + 1, pendingFindings: [] }
						: p,
				),
			);
		activeForgetHooks.add(new WeakRef(onForgetHook));
		const currentForgetGeneration = (scope?: string): Effect.Effect<number> =>
			Ref.get(stateRef).pipe(
				Effect.flatMap((s) =>
					!scope || !connection
						? Effect.succeed(s.forgetGeneration)
						: readDreamScheduleStateEffect(connection, scope).pipe(
								Effect.map((r) => Math.max(s.forgetGeneration, r?.forget_generation ?? 0)),
							),
				),
			);
		const notifyForget: DreamCoordinatorService["notifyForget"] = (scope) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const memGen = yield* Ref.modify(
					stateRef,
					(p) =>
						[
							p.forgetGeneration + 1,
							{ ...p, forgetGeneration: p.forgetGeneration + 1, pendingFindings: [] },
						] as const,
				);
				if (!connection || !scope) return memGen;
				const nextGen = Math.max(
					memGen,
					yield* bumpForgetGenerationDbEffect(connection, scope, memGen, nowMs),
				);
				yield* Ref.update(stateRef, (p) => ({
					...p,
					forgetGeneration: Math.max(p.forgetGeneration, nextGen),
					pendingFindings: [],
				}));
				return nextGen;
			});
		const recordReport = (report: DreamTickReport) =>
			Ref.update(stateRef, (s) => ({ ...s, pendingFindings: [], lastReport: report })).pipe(
				Effect.as(report),
			);
		const syncMem = (
			scope: string,
			slot: { readonly slotMs: number; readonly nextDueMs: number },
			gen: number,
			nowMs: number,
			updates: readonly { readonly threadId: string; readonly lastSeq: number }[],
			failed: readonly string[],
			isBase: boolean,
		) => {
			memSchedules.set(scope, {
				baseline_set: 1,
				last_run_slot_ms: slot.slotMs,
				next_due_ms: slot.nextDueMs,
				forget_generation: gen,
			});
			const sc = memCursors.get(scope) ?? new Map<string, DreamCursorRow>();
			memCursors.set(scope, sc);
			for (const u of updates) {
				const p = sc.get(u.threadId);
				if (!(isBase && p))
					sc.set(u.threadId, {
						scope,
						thread_id: u.threadId,
						last_seq: isBase ? u.lastSeq : Math.max(p?.last_seq ?? 0, u.lastSeq),
						baseline: isBase ? 1 : (p?.baseline ?? 0),
						failed_attempts: 0,
						last_dream_ms: nowMs,
						updated_ms: nowMs,
					});
			}
			for (const fid of failed) {
				const p = sc.get(fid);
				sc.set(fid, {
					scope,
					thread_id: fid,
					last_seq: p?.last_seq ?? 0,
					baseline: p?.baseline ?? 0,
					failed_attempts: (p?.failed_attempts ?? 0) + 1,
					last_dream_ms: p?.last_dream_ms ?? 0,
					updated_ms: nowMs,
				});
			}
		};

		const runDreamTick: DreamCoordinatorService["runDreamTick"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const enabled = yield* input.isEnabled();
				const schedule = connection
					? yield* readDreamScheduleStateEffect(connection, input.scope)
					: memSchedules.get(input.scope);
				const slotCheck = isDreamSlotDue(
					nowMs,
					input.hostId,
					schedule?.last_run_slot_ms ?? null,
					input.timezoneOffsetMinutes ?? 0,
				);
				const startGen = yield* currentForgetGeneration(input.scope);
				const makeReport = (
					phase: DreamTickReport["phase"],
					extra?: Partial<DreamTickReport>,
				): DreamTickReport => ({
					scope: input.scope,
					phase,
					baselineSet: schedule?.baseline_set === 1,
					forgetGeneration: startGen,
					abortedByForgetFence: false,
					nextDueMs: slotCheck.nextDueMs,
					slicesPlanned: 0,
					findingsCount: 0,
					droppedUncitedCount: 0,
					cursorUpdates: [],
					...extra,
				});
				if (!enabled) return yield* recordReport(makeReport("skipped_disabled"));
				if (!input.force && schedule?.baseline_set === 1 && !slotCheck.due)
					return yield* recordReport(makeReport("skipped_not_due"));

				const allCandidates: DreamCandidateThread[] = [];
				for (let offset = 0; ; offset += DREAM_INSPECT_BATCH_SIZE) {
					const batch = yield* input.listCandidates(offset, DREAM_INSPECT_BATCH_SIZE);
					allCandidates.push(...batch);
					if (batch.length < DREAM_INSPECT_BATCH_SIZE) break;
				}
				if (schedule === undefined || schedule.baseline_set === 0) {
					const cursorUpdates = yield* commitDreamBaselineEffect(connection, {
						scope: input.scope,
						candidates: allCandidates,
						slotMs: slotCheck.slotMs,
						nextDueMs: slotCheck.nextDueMs,
						forgetGeneration: startGen,
						nowMs,
					});
					if (!connection)
						syncMem(input.scope, slotCheck, startGen, nowMs, cursorUpdates, [], true);
					return yield* recordReport(makeReport("baseline", { baselineSet: true, cursorUpdates }));
				}
				const cursorMap = connection
					? yield* loadDreamCursorsMapEffect(connection, input.scope)
					: (memCursors.get(input.scope) ?? new Map<string, DreamCursorRow>());
				const prioritized = selectPrioritizedDreamCandidates(
					allCandidates,
					cursorMap,
					input.maxThreads ?? DREAM_MAX_THREADS_PER_PASS,
				);
				const slices: DreamThreadSlice[] = [];
				for (const item of prioritized) {
					const slice = buildDreamThreadSlice(
						input.scope,
						item.threadId,
						yield* input.loadEntries(
							item.threadId,
							item.lastSeq,
							item.upperSeq,
							DREAM_SLICE_MAX_ITEMS,
						),
						{ maxBytes: DREAM_SLICE_MAX_BYTES, maxItems: DREAM_SLICE_MAX_ITEMS },
					);
					if (slice) slices.push(slice);
				}
				const abortWithFence = (
					slicesPlanned: number,
					dropped = 0,
					byFence = true,
					extra?: Partial<DreamTickReport>,
				) =>
					currentForgetGeneration(input.scope).pipe(
						Effect.flatMap((gen) =>
							recordReport(
								makeReport("aborted", {
									baselineSet: true,
									forgetGeneration: gen,
									abortedByForgetFence: byFence,
									slicesPlanned,
									droppedUncitedCount: dropped,
									...extra,
								}),
							),
						),
					);
				if ((yield* currentForgetGeneration(input.scope)) !== startGen)
					return yield* abortWithFence(slices.length);
				const analystRes = yield* runParallelToollessAnalysts({
					slices,
					forgetGeneration: startGen,
					runAnalyst: input.runAnalyst,
					isStillReadable: input.isStillReadable ?? (() => Effect.succeed(true)),
					isEnabled: input.isEnabled,
					currentForgetGeneration: () => currentForgetGeneration(input.scope),
					concurrency: input.concurrency ?? DREAM_ANALYST_CONCURRENCY,
					timeoutMs: input.timeoutMs ?? DREAM_ANALYSIS_TIMEOUT_MS,
				});
				if (analystRes.abortedByForgetFence || analystRes.abortedByDisable)
					return yield* abortWithFence(
						slices.length,
						analystRes.droppedUncitedCount,
						analystRes.abortedByForgetFence,
					);
				yield* Ref.update(stateRef, (s) => ({
					...s,
					pendingFindings: s.forgetGeneration === startGen ? analystRes.findings : [],
				}));
				if ((yield* currentForgetGeneration(input.scope)) !== startGen)
					return yield* abortWithFence(slices.length, analystRes.droppedUncitedCount);
				const packet = buildConsolidationPacket(analystRes.findings);
				if (input.consolidate && analystRes.findings.length > 0) {
					const consExit = yield* Effect.exit(input.consolidate(packet, analystRes.findings));
					if (consExit._tag === "Failure")
						return yield* abortWithFence(slices.length, analystRes.droppedUncitedCount, false, {
							findingsCount: analystRes.findings.length,
							consolidationMode: packet.mode,
						});
				}
				if ((yield* currentForgetGeneration(input.scope)) !== startGen)
					return yield* abortWithFence(slices.length, analystRes.droppedUncitedCount);
				const cursorUpdates = analystRes.findings.map((f) => ({
					threadId: f.threadId,
					lastSeq: f.maxSeq,
				}));
				const commitAborted = yield* commitDreamTickResultEffect(connection, {
					scope: input.scope,
					startGen,
					cursorUpdates,
					failedThreads: analystRes.failedThreads,
					slotMs: slotCheck.slotMs,
					nextDueMs: slotCheck.nextDueMs,
					nowMs,
				});
				if (commitAborted)
					return yield* abortWithFence(slices.length, analystRes.droppedUncitedCount);
				if (!connection)
					syncMem(
						input.scope,
						slotCheck,
						startGen,
						nowMs,
						cursorUpdates,
						analystRes.failedThreads,
						false,
					);
				return yield* recordReport(
					makeReport("completed", {
						baselineSet: true,
						slicesPlanned: slices.length,
						findingsCount: analystRes.findings.length,
						droppedUncitedCount: analystRes.droppedUncitedCount,
						consolidationMode: packet.mode,
						cursorUpdates,
					}),
				);
			});

		return {
			notifyForget,
			forgetGeneration: () => Ref.get(stateRef).pipe(Effect.map((s) => s.forgetGeneration)),
			pendingFindings: () => Ref.get(stateRef).pipe(Effect.map((s) => s.pendingFindings)),
			lastReport: () => Ref.get(stateRef).pipe(Effect.map((s) => s.lastReport)),
			getCursor: (scope, threadId) =>
				connection
					? loadDreamCursorsMapEffect(connection, scope).pipe(Effect.map((m) => m.get(threadId)))
					: Effect.sync(() => memCursors.get(scope)?.get(threadId)),
			runDreamTick,
		};
	});
}

export const DreamCoordinatorLive = (
	connection?: SqliteConnection,
): Layer.Layer<DreamCoordinator> =>
	Layer.effect(DreamCoordinator, makeDreamCoordinator(connection));
