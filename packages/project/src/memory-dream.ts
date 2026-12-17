import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	bumpScopeVersionSync,
	hashNormalized,
	indexMemoryEntryFtsSync,
	type MemoryEntryRecord,
	recompileWikiPageSync,
} from "./memory.ts";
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
			"UPDATE mem_entry SET status = 'retired', revision = revision + 1, updated_at = ? WHERE id = ?",
			input.nowMs,
			entry.id,
		);
		const updated = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id = ?", entry.id);
		if (!updated) {
			throw new Error(`Missing retired mem_entry row '${entry.id}'.`);
		}
		indexMemoryEntryFtsSync(tx, updated);
		tx.run(
			"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) SELECT id,revision,audience,source_spans FROM mem_entry WHERE id=?",
			updated.id,
		);
		tx.run(
			`INSERT INTO mem_undo_delta(scope, pass_id, entry_id, op, before_json, after_json, forgotten, created_at)
				 VALUES(?, ?, ?, 'dream_retire', ?, ?, 0, ?)`,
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
	if (retiredIds.length > 0) {
		bumpScopeVersionSync(tx, input.scope, input.nowMs, true);
	}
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
		promoted.push({
			subject: first.subject,
			text: first.text,
			projects,
			minConfidence,
		});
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
		`INSERT OR IGNORE INTO mem_source_tombstones
		SELECT json_extract(s.value,'$.sourceHome'),json_extract(s.value,'$.threadId'),json_extract(s.value,'$.entryId'),json_extract(s.value,'$.entryDigest'),
			json_extract(s.value,'$.start'),json_extract(s.value,'$.end'),?,?
		FROM mem_revision_sources r,json_each(r.source_spans) s WHERE r.entry_id=?`,
		entry.id,
		watermark,
		entry.id,
	);
	tx.run(
		`INSERT OR IGNORE INTO mem_source_tombstones
 SELECT ?,source_thread_id,CAST(source_entry_id AS INTEGER),'unknown',0,9007199254740991,?,?
 FROM mem_lineage WHERE entry_id=? AND source_thread_id IS NOT NULL AND CAST(source_entry_id AS INTEGER)>0 AND NOT EXISTS(SELECT 1 FROM mem_revision_sources r,json_each(r.source_spans) s WHERE r.entry_id=? AND json_extract(s.value,'$.threadId')=source_thread_id AND json_extract(s.value,'$.entryId')=CAST(source_entry_id AS INTEGER))`,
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
		const matchingPages = tx.all<{ readonly id: string }>(
			"SELECT id FROM mem_page WHERE scope = ? AND slug = ? AND privacy = ?",
			entry.scope,
			entry.slug,
			entry.privacy,
		);
		for (const p of matchingPages) affectedPageIds.add(p.id);
	}

	const exclusionId = `mx_${derivedKey("hudson/memory/exclusion/v1", input.scope, entry.id)}`;
	tx.run(
		`INSERT OR IGNORE INTO mem_exclusion(id, scope, entry_id, subject_hash, text_hash, source_ref, forgotten_at)
				 VALUES(?, ?, ?, ?, ?, ?, ?)`,
		exclusionId,
		input.scope,
		entry.id,
		hashNormalized(entry.subject),
		hashNormalized(entry.text),
		entry.source_ref,
		input.nowMs,
	);

	tx.run(
		`UPDATE mem_entry
				 SET status = 'forgotten',
					 subject = '[FORGOTTEN]',
					 text = '[FORGOTTEN]',
					 why = NULL,
					 tags = '[]',
					 slug = NULL,
					 page_id = NULL,
					 conflict_note = NULL,
					 source_ref = NULL,
					 revision = revision + 1,
					 updated_at = ?
				 WHERE id = ?`,
		input.nowMs,
		entry.id,
	);
	tx.run("DELETE FROM mem_entry_fts WHERE entry_id = ?", entry.id);
	tx.run("DELETE FROM mem_entry_fts_trigram WHERE entry_id = ?", entry.id);
	for (const pageId of affectedPageIds) {
		recompileWikiPageSync(tx, pageId, input.nowMs);
	}
	tx.run("UPDATE mem_lineage SET quote = NULL WHERE entry_id = ?", entry.id);

	// invariant(AD-29/Forget): redact all preimages in mem_undo_delta and mark forgotten=1 so undo can never resurrect forgotten data.
	const deltaUpdate = tx.run(
		"UPDATE mem_undo_delta SET before_json = NULL, after_json = NULL, forgotten = 1 WHERE entry_id = ?",
		entry.id,
	);

	return {
		entryId: entry.id,
		exclusionId,
		redactedDeltas: deltaUpdate.changes,
	};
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
				"UPDATE mem_entry SET status = 'retired', revision = revision + 1, updated_at = ? WHERE id = ?",
				input.nowMs,
				row.entry_id,
			);
		} else {
			const before = JSON.parse(row.before_json) as MemoryEntryRecord;
			revertedRevision.set(row.entry_id, before.revision);
			const fields = [
				"category",
				"legacy_category",
				"subject",
				"text",
				"why",
				"tags",
				"slug",
				"page_id",
				"privacy",
				"authority",
				"status",
				"pinned",
				"valid_until",
				"conflict_note",
				"source_ref",
			] as const;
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
		if (!restored) {
			throw new Error(`Missing restored mem_entry row '${row.entry_id}'.`);
		}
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
