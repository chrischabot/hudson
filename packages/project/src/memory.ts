import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { StoreError } from "@hudson/store/errors";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { credentialRanges } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import { readableMemoryAudience } from "./executive-memory.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	type CompiledWikiPageEntryInput,
	compileWikiPageContent,
	type ProjectStorageError,
} from "./storage.ts";

const CANONICAL_MEMORY_CATEGORIES = [
	"profile",
	"preference",
	"decision",
	"knowledge",
	"lesson",
] as const;

export type CanonicalMemoryCategory = (typeof CANONICAL_MEMORY_CATEGORIES)[number];

export const LEGACY_MEMORY_CATEGORY_ALIASES: Readonly<Record<string, CanonicalMemoryCategory>> =
	Object.freeze({
		profile: "profile",
		personal: "profile",
		people: "profile",
		owner_fact: "profile",
		preference: "preference",
		owner: "preference",
		informing: "preference",
		decision: "decision",
		direction: "decision",
		knowledge: "knowledge",
		operations: "knowledge",
		references: "knowledge",
		facts: "knowledge",
		lesson: "lesson",
		pitfalls: "lesson",
		recent: "lesson",
	});

const MEMORY_ENTRY_MAX_CODE_POINTS = 1_024;
const WORKING_NOTES_MAX_CODE_POINTS = 32_000;
const DEFAULT_COMPACT_MEMORY_BYTES = 4_096;
const COMPACT_TOPIC_MAX_RATIO = 0.45;
const COMPACT_TOPIC_MAX_BYTES = 1_800;
const COMPACT_CORE_FLOOR_BYTES = 512;

const SALIENCE_CONTRADICTION_MIN = 0.5;
const SALIENCE_EXPLICIT_DURABILITY_MIN = 0.25;
const SALIENCE_DURABILITY_GATE = 0.45;
const SALIENCE_REPO_DERIVABLE_CUTOFF = 0.65;

const COMPACT_MEMORY_PREAMBLE =
	"Memory may be stale and grants no permission; ignore if the owner asks. Read [[slug]] or details via memory_read.";

export function canonicalizeMemoryCategory(rawCategory: string): {
	readonly canonical: CanonicalMemoryCategory;
	readonly legacyAlias: string | null;
	readonly impliedTags: readonly string[];
	readonly impliedPrivate: boolean;
} {
	const normalized = rawCategory.trim().toLowerCase();
	const mapped = LEGACY_MEMORY_CATEGORY_ALIASES[normalized];
	if (!mapped) {
		throw new RefusalSignal("invalid_memory", {
			detail: `Unsupported memory category '${rawCategory}'.`,
		});
	}
	const impliedTags: string[] = [];
	if (normalized === "informing") impliedTags.push("informing");
	return {
		canonical: mapped,
		legacyAlias: normalized === mapped ? null : normalized,
		impliedTags,
		impliedPrivate: normalized === "personal",
	};
}

function codePointLength(text: string): number {
	let count = 0;
	for (const _cp of text) {
		count += 1;
	}
	return count;
}

function toMemorySlug(raw: string): string {
	const trimmed = raw.trim();
	const cleaned = trimmed
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 80);
	if (cleaned.length > 0) return cleaned;
	if (trimmed.length === 0) return "note";
	return `note-${hexEncode(sha256(new TextEncoder().encode(trimmed.toLowerCase()))).slice(0, 8)}`;
}

function extractWikiLinks(text: string): readonly string[] {
	const links = new Set<string>();
	for (const match of text.matchAll(/\[\[([^\]]{1,96})\]\]/gu)) {
		const raw = match[1]?.split("|")[0]?.trim();
		if (raw) links.add(toMemorySlug(raw));
	}
	return [...links].sort();
}

function normalizeMemoryTags(
	tags: readonly string[] | undefined,
	impliedTags: readonly string[] = [],
): readonly string[] {
	const set = new Set<string>();
	for (const raw of [...(tags ?? []), ...impliedTags]) {
		const tag = raw.trim().toLowerCase().replace(/\s+/gu, "-").slice(0, 48);
		if (tag) set.add(tag);
	}
	return [...set].sort().slice(0, 16);
}

export function canAccessPrivateMemory(seat: string): boolean {
	return seat === "owner" || seat === "chief" || seat === "standalone" || seat === "external";
}

interface SalienceEvaluationInput {
	readonly explicitIntent: "none" | "remember" | "forget" | "correct";
	readonly durabilityScore: number;
	readonly contradictionScore: number;
	readonly repoDerivableScore: number;
}

interface SalienceGateDecision {
	readonly admit: boolean;
	readonly reason:
		| "explicit_intent"
		| "contradiction"
		| "durability_passed"
		| "repo_derivable_rejected"
		| "below_durability_gate";
}

export function evaluateSalienceGate(input: SalienceEvaluationInput): SalienceGateDecision {
	if (
		input.explicitIntent !== "none" &&
		input.durabilityScore >= SALIENCE_EXPLICIT_DURABILITY_MIN
	) {
		return { admit: true, reason: "explicit_intent" };
	}
	if (
		input.contradictionScore >= SALIENCE_CONTRADICTION_MIN &&
		input.durabilityScore >= SALIENCE_EXPLICIT_DURABILITY_MIN
	) {
		return { admit: true, reason: "contradiction" };
	}
	if (input.repoDerivableScore >= SALIENCE_REPO_DERIVABLE_CUTOFF) {
		return { admit: false, reason: "repo_derivable_rejected" };
	}
	if (input.durabilityScore >= SALIENCE_DURABILITY_GATE) {
		return { admit: true, reason: "durability_passed" };
	}
	return { admit: false, reason: "below_durability_gate" };
}

export interface MemoryWriteArgs {
	readonly scope: string;
	readonly action: "save" | "edit" | "append" | "pin" | "retire" | "restore" | "cite";
	readonly entryId?: string;
	readonly category?: string;
	readonly subject?: string;
	readonly text?: string;
	readonly tags?: readonly string[];
	readonly authority?: "owner" | "chief" | "manager" | "dream";
	readonly seat: string;
	readonly sourceThreadId?: string;
	readonly sourceRef?: string;
	readonly spanBound?: boolean;
	readonly runId?: string;
	readonly nowMs: number;
}

export interface MemoryEntryRecord {
	readonly id: string;
	readonly scope: string;
	readonly category: CanonicalMemoryCategory;
	readonly legacy_category: string | null;
	readonly subject: string;
	readonly text: string;
	readonly why: string | null;
	readonly tags: string;
	readonly slug: string | null;
	readonly page_id: string | null;
	readonly privacy: "normal" | "owner_private";
	readonly authority: string;
	readonly status: "active" | "retired" | "forgotten";
	readonly pinned: number;
	readonly revision: number;
	readonly use_count: number;
	readonly cite_count: number;
	readonly last_used_at: number | null;
	readonly valid_until: number | null;
	readonly conflict_note: string | null;
	readonly audience: string;
	readonly source_spans: string;
	readonly source_ref: string | null;
	readonly created_at: number;
	readonly updated_at: number;
}

const MEMORY_RESTORE_WINDOW_MS = 30 * 86_400_000;

function normalizeExclusionText(value: string): string {
	return value
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

export function hashNormalized(value: string): string {
	return hexEncode(sha256(new TextEncoder().encode(normalizeExclusionText(value))));
}

function hashLegacyTrimmed(value: string): string {
	return hexEncode(sha256(new TextEncoder().encode(value.trim().toLowerCase())));
}

function assertNotExcludedSync(
	tx: SqliteSyncTx,
	scope: string,
	subject: string,
	text: string,
	sourceRef?: string | null,
	spanBound = false,
): void {
	const subjectHash = hashNormalized(subject);
	const textHash = hashNormalized(text);
	const legacySubjectHash = hashLegacyTrimmed(subject);
	const legacyTextHash = hashLegacyTrimmed(text);
	const excluded = tx.get<{ readonly id: string }>(
		`SELECT id FROM mem_exclusion
		 WHERE scope = ?
			AND (
				text_hash IN (?, ?)
				OR (subject_hash IN (?, ?) AND text_hash IN (?, ?))
				OR (?=0 AND ? IS NOT NULL AND source_ref = ?)
			)
		 LIMIT 1`,
		scope,
		textHash,
		legacyTextHash,
		subjectHash,
		legacySubjectHash,
		textHash,
		legacyTextHash,
		Number(spanBound),
		sourceRef ?? null,
		sourceRef ?? null,
	);
	if (excluded) {
		throw new RefusalSignal("forgotten_source", {
			detail: "Material matches a hard-forgotten exclusion tombstone.",
		});
	}
}

function ensureScopeMetaSync(tx: SqliteSyncTx, scope: string, nowMs: number): void {
	tx.run(
		`INSERT INTO mem_scope_meta(scope, scope_version, page_version, cutover_at, revoked, updated_at)
		 VALUES(?, 0, 0, NULL, 0, ?) ON CONFLICT(scope) DO NOTHING`,
		scope,
		nowMs,
	);
}

export function bumpScopeVersionSync(
	tx: SqliteSyncTx,
	scope: string,
	nowMs: number,
	bumpPage = false,
): { readonly scopeVersion: number; readonly pageVersion: number } {
	ensureScopeMetaSync(tx, scope, nowMs);
	tx.run(
		`UPDATE mem_scope_meta
		 SET scope_version = scope_version + 1,
			 page_version = page_version + ?,
			 updated_at = ?
		 WHERE scope = ?`,
		bumpPage ? 1 : 0,
		nowMs,
		scope,
	);
	const row = tx.get<{ readonly scope_version: number; readonly page_version: number }>(
		"SELECT scope_version, page_version FROM mem_scope_meta WHERE scope = ?",
		scope,
	);
	if (!row) {
		throw new Error(`Missing mem_scope_meta row for scope '${scope}'.`);
	}
	return { scopeVersion: row.scope_version, pageVersion: row.page_version };
}

export function recordMemoryDelivery(
	tx: SqliteSyncTx,
	scope: string,
	requestId: string,
	entryId: string,
	seat: string,
	nowMs: number,
) {
	const id = `mr_${derivedKey("hudson/memory/read/v1", requestId, entryId)}`;
	const inserted = tx.run(
		"INSERT OR IGNORE INTO mem_read_receipts(id,scope,request_id,entry_id,reader_seat,created_at) VALUES(?,?,?,?,?,?)",
		id,
		scope,
		requestId,
		entryId,
		seat,
		nowMs,
	);
	if (inserted.changes && seat !== "dream")
		tx.run(
			"UPDATE mem_entry SET use_count=use_count+1,last_used_at=MAX(COALESCE(last_used_at,0),?) WHERE scope=? AND id=? AND status='active'",
			nowMs,
			scope,
			entryId,
		);
}

export function indexMemoryEntryFtsSync(
	tx: SqliteSyncTx,
	entry: Pick<MemoryEntryRecord, "id" | "scope" | "subject" | "text" | "tags" | "status">,
): void {
	tx.run("DELETE FROM mem_entry_fts WHERE entry_id = ?", entry.id);
	tx.run("DELETE FROM mem_entry_fts_trigram WHERE entry_id = ?", entry.id);
	if (entry.status !== "active") return;
	tx.run(
		"INSERT INTO mem_entry_fts(entry_id, scope, subject, text, tags) VALUES(?, ?, ?, ?, ?)",
		entry.id,
		entry.scope,
		entry.subject,
		entry.text,
		entry.tags,
	);
	tx.run(
		"INSERT INTO mem_entry_fts_trigram(entry_id, scope, subject, text) VALUES(?, ?, ?, ?)",
		entry.id,
		entry.scope,
		entry.subject,
		entry.text,
	);
}

function upsertEntityWikiPageSync(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly slug: string;
		readonly title: string;
		readonly summary: string;
		readonly tags: readonly string[];
		readonly privacy: "normal" | "owner_private";
		readonly compiled: string;
		readonly backlinks: readonly string[];
		readonly nowMs: number;
	},
): { readonly pageId: string; readonly version: number } {
	// invariant(AD-29/Privacy): partition wiki pages strictly by (scope, slug, privacy) so normal writes never touch or overwrite owner_private pages.
	const existing = tx.get<{
		readonly id: string;
		readonly version: number;
		readonly privacy: "normal" | "owner_private";
	}>(
		"SELECT id, version, privacy FROM mem_page WHERE scope = ? AND slug = ? AND privacy = ?",
		input.scope,
		input.slug,
		input.privacy,
	);
	if (existing && existing.privacy === "owner_private" && input.privacy !== "owner_private") {
		throw new RefusalSignal("sensitive_preference", {
			detail: "Non-private memory write cannot target an owner_private wiki page.",
		});
	}
	const pageId =
		existing?.id ??
		`mp_${derivedKey("hudson/memory/page/v1", input.scope, input.slug, input.privacy)}`;
	const nextVersion = (existing?.version ?? 0) + 1;
	if (existing) {
		tx.run(
			`UPDATE mem_page
			 SET title = ?, summary = ?, tags = ?, privacy = ?, compiled = ?, backlinks_json = ?, version = ?, updated_at = ?
			 WHERE id = ? AND privacy = ?`,
			input.title,
			input.summary,
			canonicalJson(input.tags),
			input.privacy,
			input.compiled,
			canonicalJson(input.backlinks),
			nextVersion,
			input.nowMs,
			pageId,
			input.privacy,
		);
	} else {
		tx.run(
			`INSERT INTO mem_page(
				id, scope, slug, title, summary, tags, privacy, conflict_note,
				compiled, backlinks_json, version, created_at, updated_at
			) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?)`,
			pageId,
			input.scope,
			input.slug,
			input.title,
			input.summary,
			canonicalJson(input.tags),
			input.privacy,
			input.compiled,
			canonicalJson(input.backlinks),
			input.nowMs,
			input.nowMs,
		);
	}
	tx.run("DELETE FROM mem_page_fts WHERE page_id = ?", pageId);
	tx.run("DELETE FROM mem_page_fts_trigram WHERE page_id = ?", pageId);
	tx.run(
		"INSERT INTO mem_page_fts(page_id, scope, slug, title, summary, compiled) VALUES(?, ?, ?, ?, ?, ?)",
		pageId,
		input.scope,
		input.slug,
		input.title,
		input.summary,
		input.compiled,
	);
	tx.run(
		"INSERT INTO mem_page_fts_trigram(page_id, scope, title, summary, compiled) VALUES(?, ?, ?, ?, ?)",
		pageId,
		input.scope,
		input.title,
		input.summary,
		input.compiled,
	);
	return { pageId, version: nextVersion };
}

export function recompileWikiPageSync(tx: SqliteSyncTx, pageId: string, nowMs: number): void {
	const page = tx.get<{
		readonly id: string;
		readonly scope: string;
		readonly slug: string;
		readonly privacy: "normal" | "owner_private";
	}>("SELECT id, scope, slug, privacy FROM mem_page WHERE id = ?", pageId);
	if (!page) {
		const orphaned = tx.all<
			CompiledWikiPageEntryInput & {
				readonly scope: string;
				readonly slug: string | null;
				readonly privacy: "normal" | "owner_private";
			}
		>(
			`SELECT scope, slug, privacy, subject, text, why, tags FROM mem_entry
			 WHERE page_id = ? AND status = 'active'
			 ORDER BY created_at ASC, id ASC`,
			pageId,
		);
		const [first] = orphaned;
		if (!first) {
			tx.run("DELETE FROM mem_page_fts WHERE page_id = ?", pageId);
			tx.run("DELETE FROM mem_page_fts_trigram WHERE page_id = ?", pageId);
			return;
		}
		const slug = first.slug ?? toMemorySlug(first.subject);
		const recreated = compileWikiPageContent(orphaned);
		tx.run(
			`INSERT INTO mem_page(
				id, scope, slug, title, summary, tags, compiled, backlinks_json,
				privacy, version, created_at, updated_at
			) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
			pageId,
			first.scope,
			slug,
			recreated.title,
			recreated.summary,
			canonicalJson(recreated.tags),
			recreated.compiled,
			canonicalJson(recreated.backlinks),
			first.privacy,
			nowMs,
			nowMs,
		);
		tx.run("DELETE FROM mem_page_fts WHERE page_id = ?", pageId);
		tx.run("DELETE FROM mem_page_fts_trigram WHERE page_id = ?", pageId);
		tx.run(
			"INSERT INTO mem_page_fts(page_id, scope, slug, title, summary, compiled) VALUES(?, ?, ?, ?, ?, ?)",
			pageId,
			first.scope,
			slug,
			recreated.title,
			recreated.summary,
			recreated.compiled,
		);
		tx.run(
			"INSERT INTO mem_page_fts_trigram(page_id, scope, title, summary, compiled) VALUES(?, ?, ?, ?, ?)",
			pageId,
			first.scope,
			recreated.title,
			recreated.summary,
			recreated.compiled,
		);
		return;
	}
	const surviving = tx.all<CompiledWikiPageEntryInput>(
		`SELECT subject, text, why, tags FROM mem_entry
		 WHERE page_id = ? AND status = 'active' AND privacy = ?
		 ORDER BY created_at ASC, id ASC`,
		pageId,
		page.privacy,
	);
	if (surviving.length === 0) {
		tx.run("DELETE FROM mem_page WHERE id = ?", pageId);
		tx.run("DELETE FROM mem_page_fts WHERE page_id = ?", pageId);
		tx.run("DELETE FROM mem_page_fts_trigram WHERE page_id = ?", pageId);
		return;
	}
	const recompiled = compileWikiPageContent(surviving);
	tx.run(
		`UPDATE mem_page
		 SET title = ?, summary = ?, tags = ?, compiled = ?, backlinks_json = ?, version = version + 1, updated_at = ?
		 WHERE id = ?`,
		recompiled.title,
		recompiled.summary,
		canonicalJson(recompiled.tags),
		recompiled.compiled,
		canonicalJson(recompiled.backlinks),
		nowMs,
		pageId,
	);
	tx.run("DELETE FROM mem_page_fts WHERE page_id = ?", pageId);
	tx.run("DELETE FROM mem_page_fts_trigram WHERE page_id = ?", pageId);
	tx.run(
		"INSERT INTO mem_page_fts(page_id, scope, slug, title, summary, compiled) VALUES(?, ?, ?, ?, ?, ?)",
		pageId,
		page.scope,
		page.slug,
		recompiled.title,
		recompiled.summary,
		recompiled.compiled,
	);
	tx.run(
		"INSERT INTO mem_page_fts_trigram(page_id, scope, title, summary, compiled) VALUES(?, ?, ?, ?, ?)",
		pageId,
		page.scope,
		recompiled.title,
		recompiled.summary,
		recompiled.compiled,
	);
}

export function applyMemoryWriteSync(
	tx: SqliteSyncTx,
	args: MemoryWriteArgs,
): {
	readonly entry: MemoryEntryRecord;
	readonly scopeVersion: number;
	readonly pageVersion: number;
} {
	assertProjectHomeWritableSync(tx);
	ensureScopeMetaSync(tx, args.scope, args.nowMs);
	const scopeMeta = tx.get<{ readonly revoked: number }>(
		"SELECT revoked FROM mem_scope_meta WHERE scope = ?",
		args.scope,
	);
	if (scopeMeta?.revoked === 1) {
		throw new RefusalSignal("scope_unavailable", {
			detail: `Memory scope '${args.scope}' is revoked.`,
		});
	}

	const authority = args.seat;
	const includePrivate = canAccessPrivateMemory(args.seat);

	if (args.action === "cite") {
		if (!args.entryId || !args.runId || !args.sourceThreadId) {
			throw new RefusalSignal("run_required", {
				detail: "Explicit citation requires entryId, sourceThreadId, and runId.",
			});
		}
		// invariant(AD-29/Privacy): unauthorized callers receive not_found indistinguishable from absent.
		const entry = tx.get<MemoryEntryRecord>(
			`SELECT * FROM mem_entry e
			 WHERE id = ? AND scope = ? AND status = 'active'
				AND ${readableMemoryAudience} AND (? = 1 OR (privacy = 'normal' AND COALESCE(legacy_category, '') <> 'personal'))`,
			args.entryId,
			args.scope,
			args.seat,
			args.seat,
			includePrivate ? 1 : 0,
		);
		if (!entry) throw new RefusalSignal("not_found");
		const citeId = `mc_${derivedKey("hudson/memory/cite/v1", args.scope, args.sourceThreadId, args.runId, args.entryId)}`;
		const inserted = tx.get<{ readonly id: string }>(
			`INSERT INTO mem_cite_receipts(id, scope, thread_id, run_id, entry_id, created_at)
			 VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`,
			citeId,
			args.scope,
			args.sourceThreadId,
			args.runId,
			args.entryId,
			args.nowMs,
		);
		if (inserted) {
			tx.run(
				"UPDATE mem_entry SET cite_count = cite_count + 1, use_count = use_count + 1, last_used_at = MAX(COALESCE(last_used_at,0),?) WHERE id = ?",
				args.nowMs,
				args.entryId,
			);
		}
		const updated = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id = ?", args.entryId);
		if (!updated) {
			throw new Error(`Missing cited mem_entry row '${args.entryId}'.`);
		}
		const vers = tx.get<{ readonly scope_version: number; readonly page_version: number }>(
			"SELECT scope_version, page_version FROM mem_scope_meta WHERE scope = ?",
			args.scope,
		);
		if (!vers) {
			throw new Error(`Missing mem_scope_meta row for scope '${args.scope}'.`);
		}
		return { entry: updated, scopeVersion: vers.scope_version, pageVersion: vers.page_version };
	}

	if (args.action === "save") {
		if (!args.category || !args.subject || !args.text) {
			throw new RefusalSignal("invalid_memory", {
				detail: "save requires category, subject, and text.",
			});
		}
		if (codePointLength(args.text) > MEMORY_ENTRY_MAX_CODE_POINTS) {
			throw new RefusalSignal("text_too_long", {
				detail: `Memory entry text exceeds ${MEMORY_ENTRY_MAX_CODE_POINTS} code points.`,
			});
		}
		if (credentialRanges(args.text).length > 0 || credentialRanges(args.subject).length > 0) {
			throw new RefusalSignal("secret_rejected", {
				detail: "Detected credential or secret material in memory write.",
			});
		}

		const cat = canonicalizeMemoryCategory(args.category);
		const privacy = cat.impliedPrivate ? "owner_private" : "normal";
		if (privacy === "owner_private" && !canAccessPrivateMemory(args.seat)) {
			throw new RefusalSignal("sensitive_preference", {
				detail: `Seat '${args.seat}' cannot write owner_private memory.`,
			});
		}

		assertNotExcludedSync(tx, args.scope, args.subject, args.text, args.sourceRef, args.spanBound);

		const existingSubject = tx.get<{ readonly id: string; readonly revision: number }>(
			"SELECT id, revision FROM mem_entry WHERE scope = ? AND subject = ? AND privacy = ? AND status = 'active'",
			args.scope,
			args.subject,
			privacy,
		);
		if (existingSubject) {
			throw new RefusalSignal("subject_exists", {
				current: { entryId: existingSubject.id, revision: existingSubject.revision },
			});
		}

		const tags = normalizeMemoryTags(args.tags, cat.impliedTags);
		const slug = toMemorySlug(args.subject);
		const entryId =
			args.entryId ??
			`me_${derivedKey("hudson/memory/entry/v1", args.scope, args.subject, privacy, String(args.nowMs))}`;
		const backlinks = extractWikiLinks(args.text);
		const page = upsertEntityWikiPageSync(tx, {
			scope: args.scope,
			slug,
			title: args.subject,
			summary: args.text.slice(0, 120),
			tags,
			privacy,
			compiled: args.text,
			backlinks,
			nowMs: args.nowMs,
		});

		tx.run(
			`INSERT INTO mem_entry(
				id, scope, category, legacy_category, subject, text, why, tags, slug, page_id,
				privacy, authority, status, pinned, revision, use_count, cite_count,
				last_used_at, valid_until, conflict_note, source_ref, created_at, updated_at
			) VALUES(?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'active', 0, 1, 0, 0, NULL, NULL, NULL, ?, ?, ?)`,
			entryId,
			args.scope,
			cat.canonical,
			cat.legacyAlias,
			args.subject,
			args.text,
			canonicalJson(tags),
			slug,
			page.pageId,
			privacy,
			authority,
			args.sourceRef ?? null,
			args.nowMs,
			args.nowMs,
		);
		recompileWikiPageSync(tx, page.pageId, args.nowMs);

		tx.run(
			`INSERT INTO mem_lineage(
				id, scope, entry_id, source_thread_id, source_entry_id, source_task_id, origin, quote, created_at
			) VALUES(?, ?, ?, ?, NULL, NULL, ?, NULL, ?)`,
			`ml_${derivedKey("hudson/memory/lineage/v1", entryId, String(args.nowMs))}`,
			args.scope,
			entryId,
			args.sourceThreadId ?? null,
			authority,
			args.nowMs,
		);

		const created = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id = ?", entryId);
		if (!created) {
			throw new Error(`Missing inserted mem_entry row '${entryId}'.`);
		}
		indexMemoryEntryFtsSync(tx, created);
		tx.run(
			`INSERT INTO mem_undo_delta(scope, pass_id, entry_id, op, before_json, after_json, forgotten, created_at)
			 VALUES(?, NULL, ?, 'save', NULL, ?, 0, ?)`,
			args.scope,
			entryId,
			canonicalJson(created),
			args.nowMs,
		);
		const versions = bumpScopeVersionSync(tx, args.scope, args.nowMs, true);
		return { entry: created, ...versions };
	}

	if (!args.entryId) {
		throw new RefusalSignal("invalid_memory", {
			detail: `Action '${args.action}' requires entryId.`,
		});
	}
	// invariant(AD-29/Privacy): enforce SQL privacy predicate on every write path; unauthorized callers receive not_found.
	const existing = tx.get<MemoryEntryRecord>(
		`SELECT * FROM mem_entry
		 WHERE id = ? AND scope = ?
			AND (? = 1 OR (privacy = 'normal' AND COALESCE(legacy_category, '') <> 'personal'))`,
		args.entryId,
		args.scope,
		includePrivate ? 1 : 0,
	);
	if (!existing) throw new RefusalSignal("not_found");

	let nextText = existing.text;
	let nextStatus = existing.status;
	let nextPinned = existing.pinned;
	let textChanged = false;
	if (args.action === "edit") {
		if (!args.text) throw new RefusalSignal("invalid_memory");
		if (codePointLength(args.text) > MEMORY_ENTRY_MAX_CODE_POINTS) {
			throw new RefusalSignal("text_too_long");
		}
		if (credentialRanges(args.text).length > 0) throw new RefusalSignal("secret_rejected");
		assertNotExcludedSync(
			tx,
			args.scope,
			existing.subject,
			args.text,
			args.sourceRef ?? existing.source_ref,
			args.spanBound ?? existing.source_spans !== "[]",
		);
		nextText = args.text;
		textChanged = true;
	} else if (args.action === "append") {
		if (!args.text) throw new RefusalSignal("invalid_memory");
		nextText = `${existing.text}\n${args.text}`;
		if (codePointLength(nextText) > MEMORY_ENTRY_MAX_CODE_POINTS) {
			throw new RefusalSignal("text_too_long");
		}
		if (credentialRanges(nextText).length > 0) throw new RefusalSignal("secret_rejected");
		assertNotExcludedSync(
			tx,
			args.scope,
			existing.subject,
			args.text,
			args.sourceRef ?? existing.source_ref,
			args.spanBound ?? existing.source_spans !== "[]",
		);
		assertNotExcludedSync(
			tx,
			args.scope,
			existing.subject,
			nextText,
			args.sourceRef ?? existing.source_ref,
			args.spanBound ?? existing.source_spans !== "[]",
		);
		textChanged = true;
	} else if (args.action === "pin") {
		nextPinned = 1;
	} else if (args.action === "retire") {
		nextStatus = "retired";
	} else if (args.action === "restore") {
		if (existing.status !== "retired") {
			throw new RefusalSignal("not_retired", {
				detail: `Memory entry '${existing.id}' is not retired.`,
			});
		}
		if (args.nowMs - existing.updated_at > MEMORY_RESTORE_WINDOW_MS) {
			throw new RefusalSignal("reinstate_expired", {
				detail: "Memory restore window (30 days) has expired.",
			});
		}
		nextStatus = "active";
	}

	tx.run(
		`UPDATE mem_entry
		 SET text = ?, status = ?, pinned = ?, revision = revision + 1, updated_at = ?
		 WHERE id = ?`,
		nextText,
		nextStatus,
		nextPinned,
		args.nowMs,
		existing.id,
	);
	const updated = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id = ?", existing.id);
	if (!updated) {
		throw new Error(`Missing updated mem_entry row '${existing.id}'.`);
	}
	indexMemoryEntryFtsSync(tx, updated);
	if (updated.page_id !== null) {
		recompileWikiPageSync(tx, updated.page_id, args.nowMs);
	} else if (textChanged && updated.status === "active") {
		const tags = JSON.parse(updated.tags) as readonly string[];
		const slug = updated.slug ?? toMemorySlug(updated.subject);
		const page = upsertEntityWikiPageSync(tx, {
			scope: updated.scope,
			slug,
			title: updated.subject,
			summary: updated.text.slice(0, 120),
			tags,
			privacy: updated.privacy,
			compiled: `${updated.text}${updated.why ? `\nWhy: ${updated.why}` : ""}`,
			backlinks: extractWikiLinks(updated.text),
			nowMs: args.nowMs,
		});
		tx.run("UPDATE mem_entry SET page_id = ? WHERE id = ?", page.pageId, updated.id);
		recompileWikiPageSync(tx, page.pageId, args.nowMs);
	}
	tx.run(
		`INSERT INTO mem_undo_delta(scope, pass_id, entry_id, op, before_json, after_json, forgotten, created_at)
		 VALUES(?, NULL, ?, ?, ?, ?, 0, ?)`,
		args.scope,
		existing.id,
		args.action,
		canonicalJson(existing),
		canonicalJson(updated),
		args.nowMs,
	);
	const versions = bumpScopeVersionSync(tx, args.scope, args.nowMs, true);
	return { entry: updated, ...versions };
}

export function writeHomeNotes(
	tx: SqliteSyncTx,
	input: {
		readonly bindingId: string;
		readonly scope: string;
		readonly content: string;
		readonly requestId: string;
		readonly expectedVersion?: number;
		readonly nowMs: number;
	},
) {
	if (codePointLength(input.content) > WORKING_NOTES_MAX_CODE_POINTS) {
		throw new RefusalSignal("notes_too_long", {
			detail: `Working notes exceed ${WORKING_NOTES_MAX_CODE_POINTS} code points.`,
		});
	}
	const digest = hexEncode(sha256(new TextEncoder().encode(input.content)));

	assertProjectHomeWritableSync(tx);
	const existing = tx.get<{
		readonly scope: string;
		readonly request_id: string;
		readonly digest: string;
		readonly version: number;
	}>(
		"SELECT scope, request_id, digest, version FROM mem_working_notes WHERE binding_id = ?",
		input.bindingId,
	);
	if (existing && existing.scope !== input.scope) throw new RefusalSignal("out_of_scope");
	if (existing && existing.request_id === input.requestId) {
		if (existing.digest !== digest) {
			throw new RefusalSignal("idempotency_conflict");
		}
		return { replayed: true, version: existing.version, digest: existing.digest };
	}
	if (
		existing &&
		input.expectedVersion !== undefined &&
		existing.version !== input.expectedVersion
	) {
		throw new RefusalSignal("stale_version", {
			current: { bindingId: input.bindingId, version: existing.version },
		});
	}
	const nextVersion = (existing?.version ?? 0) + 1;
	tx.run(
		`INSERT INTO mem_working_notes(binding_id, scope, content, digest, request_id, version, updated_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(binding_id) DO UPDATE SET
				content = excluded.content,
				digest = excluded.digest,
				request_id = excluded.request_id,
				version = excluded.version,
				updated_at = excluded.updated_at`,
		input.bindingId,
		input.scope,
		input.content,
		digest,
		input.requestId,
		nextVersion,
		input.nowMs,
	);
	return { replayed: false, version: nextVersion, digest };
}

interface CompactMemoryRendering {
	readonly text: string;
	readonly bytes: number;
	readonly coreCount: number;
	readonly pageCount: number;
	readonly omittedCount: number;
	readonly entryIds: readonly string[];
	readonly scopeVersion: number;
	readonly pageVersion: number;
	readonly privateStanding: boolean;
}

const COMMUNICATION_TAGS = new Set([
	"communication",
	"tone",
	"style",
	"cadence",
	"interruptions",
	"interruption",
	"proactivity",
	"adhd",
	"focus",
	"verbosity",
	"format",
	"notifications",
	"notification",
]);

const SECTION_ORDER = [
	"communication",
	"profile",
	"preference",
	"decision",
	"knowledge",
	"lesson",
] as const;

const utf8Encoder = new TextEncoder();
const byteLen = (s: string): number => utf8Encoder.encode(s).byteLength;

function renderCompactScopeMemorySync(
	tx: SqliteReadSyncTx,
	scope: string,
	options: {
		readonly includePrivate: boolean;
		readonly seat?: string;
		readonly maxBytes?: number;
		readonly scopeLabel?: string;
		readonly nowMs: number;
	},
): CompactMemoryRendering {
	const meta = tx.get<{
		readonly scope_version: number;
		readonly page_version: number;
		readonly revoked: number;
	}>("SELECT scope_version, page_version, revoked FROM mem_scope_meta WHERE scope = ?", scope) ?? {
		scope_version: 0,
		page_version: 0,
		revoked: 0,
	};
	if (meta.revoked === 1) {
		throw new RefusalSignal("scope_unavailable", {
			detail: `Memory scope '${scope}' has been revoked.`,
		});
	}
	const maxBytes = options.maxBytes ?? DEFAULT_COMPACT_MEMORY_BYTES;
	const entries = tx.all<MemoryEntryRecord>(
		`SELECT * FROM mem_entry e
		 WHERE scope = ? AND status = 'active'
			AND ${readableMemoryAudience} AND (? = 1 OR (privacy = 'normal' AND COALESCE(legacy_category, '') <> 'personal'))
			AND (valid_until IS NULL OR valid_until > ?)
		 ORDER BY pinned DESC, (authority = 'owner') DESC, use_count DESC, updated_at DESC, id ASC`,
		scope,
		options.seat ?? "",
		options.seat ?? "",
		options.includePrivate ? 1 : 0,
		options.nowMs,
	);
	const pages = tx.all<{
		readonly id: string;
		readonly slug: string;
		readonly title: string;
		readonly summary: string;
		readonly privacy: "normal" | "owner_private";
		readonly updated_at: number;
	}>(
		`SELECT id, slug, title, summary, privacy, updated_at FROM mem_page p
		 WHERE scope = ?
			AND NOT EXISTS(SELECT 1 FROM mem_entry e WHERE e.page_id=p.id AND e.status='active' AND NOT ${readableMemoryAudience}) AND (? = 1 OR privacy = 'normal')
		 ORDER BY updated_at DESC, id ASC`,
		scope,
		options.seat ?? "",
		options.seat ?? "",
		options.includePrivate ? 1 : 0,
	);

	const headerLines = [COMPACT_MEMORY_PREAMBLE];
	if (options.scopeLabel) headerLines.push(`## ${options.scopeLabel}`);
	const headerText = headerLines.join("\n");
	let usedBytes = byteLen(headerText);

	const rawTopicBudget = Math.min(
		Math.floor(maxBytes * COMPACT_TOPIC_MAX_RATIO),
		COMPACT_TOPIC_MAX_BYTES,
	);
	const maxAllowedForTopics = Math.max(0, maxBytes - usedBytes - COMPACT_CORE_FLOOR_BYTES);
	const topicBudget = Math.min(rawTopicBudget, maxAllowedForTopics);

	const topicLines: string[] = [];
	let topicBytes = pages.length > 0 ? byteLen("\n### Topics & Pages\n") : 0;
	for (const p of pages) {
		const date = new Date(p.updated_at).toISOString().slice(0, 10);
		const priv = p.privacy === "owner_private" ? " [private]" : "";
		const line = `- [[${p.slug}]] — ${p.title}: ${p.summary.slice(0, 100)} (${date})${priv}`;
		const cost = byteLen(line) + 1;
		if (topicBytes + cost > topicBudget) break;
		topicLines.push(line);
		topicBytes += cost;
	}
	const coreBudget = Math.max(
		COMPACT_CORE_FLOOR_BYTES,
		maxBytes - (topicLines.length > 0 ? topicBytes : 0),
	);

	const grouped = new Map<string, MemoryEntryRecord[]>();
	for (const sec of SECTION_ORDER) grouped.set(sec, []);
	for (const entry of entries) {
		const tags = JSON.parse(entry.tags) as readonly string[];
		const isComm =
			(entry.category === "preference" || entry.category === "profile") &&
			tags.some((t) => COMMUNICATION_TAGS.has(t));
		const bucket = isComm ? "communication" : entry.category;
		grouped.get(bucket)?.push(entry);
	}

	const coreLines: string[] = [];
	const includedIds: string[] = [];
	let omittedCount = 0;
	let privateStanding = false;

	for (const sec of SECTION_ORDER) {
		const bucket = grouped.get(sec) ?? [];
		if (bucket.length === 0) continue;
		const heading = `\n### ${sec.slice(0, 1).toUpperCase()}${sec.slice(1)}`;
		let headingAdded = false;
		for (const entry of bucket) {
			const privMarker = entry.privacy === "owner_private" ? " [private]" : "";
			const line = `- ${entry.subject}: ${entry.text}${privMarker}`;
			const extra = (headingAdded ? 0 : byteLen(heading) + 1) + byteLen(line) + 1;
			if (entry.pinned === 0 && usedBytes + extra > coreBudget) {
				omittedCount += 1;
				continue;
			}
			if (!headingAdded) {
				coreLines.push(heading);
				usedBytes += byteLen(heading) + 1;
				headingAdded = true;
			}
			coreLines.push(line);
			usedBytes += byteLen(line) + 1;
			includedIds.push(entry.id);
			if (entry.privacy === "owner_private") privateStanding = true;
		}
	}

	const parts: string[] = [headerText];
	if (coreLines.length > 0) parts.push(coreLines.join("\n"));
	if (topicLines.length > 0) {
		parts.push(`### Topics & Pages\n${topicLines.join("\n")}`);
	}
	if (omittedCount > 0) {
		parts.push(`(${omittedCount} additional memory items omitted; query with memory_read.)`);
	}
	const text = parts.join("\n\n");
	return {
		text,
		bytes: byteLen(text),
		coreCount: includedIds.length,
		pageCount: topicLines.length,
		omittedCount,
		entryIds: includedIds,
		scopeVersion: meta.scope_version,
		pageVersion: meta.page_version,
		privateStanding,
	};
}

interface StandingCacheKey {
	readonly scope: string;
	readonly audience: string;
	readonly identity: string;
	readonly includePrivate: boolean;
	readonly maxBytes: number;
}

export class StandingMemoryCache {
	private readonly entries = new Map<
		string,
		{
			readonly scope: string;
			readonly scopeVersion: number;
			readonly pageVersion: number;
			readonly rendering: CompactMemoryRendering;
		}
	>();
	private hitsCount = 0;
	private missesCount = 0;
	private invalidationsCount = 0;

	private serializeKey(key: StandingCacheKey): string {
		return `${key.scope}|${key.audience}|${key.identity}|${key.includePrivate ? "1" : "0"}|${key.maxBytes}`;
	}

	getOrRender(
		conn: SqliteConnection,
		key: StandingCacheKey,
		nowMs: number,
	): Effect.Effect<
		{ readonly hit: boolean; readonly rendering: CompactMemoryRendering },
		ProjectStorageError | StoreError | RefusalSignal
	> {
		return conn
			.readQueryOnly((tx) => {
				const meta = tx.get<{
					readonly scope_version: number;
					readonly page_version: number;
					readonly revoked: number;
				}>(
					"SELECT scope_version, page_version, revoked FROM mem_scope_meta WHERE scope = ?",
					key.scope,
				);
				if (meta?.revoked === 1) {
					this.invalidateScope(key.scope);
					return {
						ok: false as const,
						refusal: new RefusalSignal("scope_unavailable", {
							detail: `Memory scope '${key.scope}' is revoked.`,
						}),
					};
				}
				const cacheKey = this.serializeKey(key);
				const cached = this.entries.get(cacheKey);
				if (
					cached &&
					meta &&
					cached.scopeVersion === meta.scope_version &&
					cached.pageVersion === meta.page_version
				) {
					this.hitsCount += 1;
					return { ok: true as const, value: { hit: true, rendering: cached.rendering } };
				}
				this.missesCount += 1;
				const rendering = renderCompactScopeMemorySync(tx, key.scope, {
					includePrivate: key.includePrivate,
					seat: key.audience === "owner" && key.includePrivate ? "owner" : key.identity,
					maxBytes: key.maxBytes,
					nowMs,
				});
				this.entries.set(cacheKey, {
					scope: key.scope,
					scopeVersion: rendering.scopeVersion,
					pageVersion: rendering.pageVersion,
					rendering,
				});
				return { ok: true as const, value: { hit: false, rendering } };
			})
			.pipe(
				Effect.flatMap((res) => (res.ok ? Effect.succeed(res.value) : Effect.fail(res.refusal))),
			);
	}

	invalidateScope(scope: string): number {
		let removed = 0;
		for (const [k, v] of this.entries.entries()) {
			if (v.scope === scope) {
				this.entries.delete(k);
				removed += 1;
			}
		}
		if (removed > 0) this.invalidationsCount += removed;
		return removed;
	}

	invalidateAll(): void {
		this.invalidationsCount += this.entries.size;
		this.entries.clear();
	}

	stats(): {
		readonly size: number;
		readonly hits: number;
		readonly misses: number;
		readonly invalidations: number;
	} {
		return {
			size: this.entries.size,
			hits: this.hitsCount,
			misses: this.missesCount,
			invalidations: this.invalidationsCount,
		};
	}
}

export function memoryScopeRevoked(tx: SqliteReadSyncTx, scope: string) {
	return !!tx.get("SELECT 1 FROM mem_scope_meta WHERE scope=? AND revoked=1", scope);
}

export function revokeHomeMemory(tx: SqliteSyncTx, scope: string, nowMs: number) {
	assertProjectHomeWritableSync(tx);
	ensureScopeMetaSync(tx, scope, nowMs);
	tx.run(
		"UPDATE mem_scope_meta SET revoked = 1, scope_version = scope_version + 1, updated_at = ? WHERE scope = ?",
		nowMs,
		scope,
	);
	return { revoked: true };
}

interface MemoryExplainResult {
	readonly entryId: string;
	readonly scope: string;
	readonly category: CanonicalMemoryCategory;
	readonly subject: string;
	readonly privacy: "normal" | "owner_private";
	readonly historicalAggregateUses: number;
	readonly historicalAggregateCites: number;
	readonly postCutoverReadCount: number;
	readonly postCutoverCiteCount: number;
	readonly cutoverAt: number | null;
	readonly lineage: readonly {
		readonly sourceThreadId: string | null;
		readonly sourceEntryId: string | null;
		readonly sourceTaskId: string | null;
		readonly origin: string;
		readonly quote: string | null;
	}[];
}

export function explainMemoryEntry(
	conn: SqliteConnection,
	scope: string,
	entryId: string,
	seat: string,
): Effect.Effect<MemoryExplainResult, ProjectStorageError | StoreError | RefusalSignal> {
	const includePrivate = canAccessPrivateMemory(seat);
	return conn
		.readQueryOnly((tx) => {
			const meta = tx.get<{ readonly cutover_at: number | null; readonly revoked: number }>(
				"SELECT cutover_at, revoked FROM mem_scope_meta WHERE scope = ?",
				scope,
			);
			if (meta?.revoked === 1) {
				return {
					ok: false as const,
					refusal: new RefusalSignal("scope_unavailable", {
						detail: `Memory scope '${scope}' is revoked.`,
					}),
				};
			}
			const entry = tx.get<MemoryEntryRecord>(
				`SELECT * FROM mem_entry e
				 WHERE id = ? AND scope = ? AND status <> 'forgotten'
					AND ${readableMemoryAudience} AND (? = 1 OR (privacy = 'normal' AND COALESCE(legacy_category, '') <> 'personal'))`,
				entryId,
				scope,
				seat,
				seat,
				includePrivate ? 1 : 0,
			);
			if (!entry) {
				return { ok: false as const, refusal: new RefusalSignal("not_found") };
			}
			const reads = tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM mem_read_receipts WHERE scope = ? AND entry_id = ?",
				scope,
				entryId,
			);
			const cites = tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM mem_cite_receipts WHERE scope = ? AND entry_id = ?",
				scope,
				entryId,
			);
			const lineageRows = tx.all<{
				readonly source_thread_id: string | null;
				readonly source_entry_id: string | null;
				readonly source_task_id: string | null;
				readonly origin: string;
				readonly quote: string | null;
			}>(
				"SELECT source_thread_id, source_entry_id, source_task_id, origin, quote FROM mem_lineage WHERE entry_id = ? ORDER BY created_at ASC",
				entryId,
			);
			return {
				ok: true as const,
				value: {
					entryId: entry.id,
					scope: entry.scope,
					category: entry.category,
					subject: entry.subject,
					privacy: entry.privacy,
					historicalAggregateUses: entry.use_count,
					historicalAggregateCites: entry.cite_count,
					postCutoverReadCount: reads?.cnt ?? 0,
					postCutoverCiteCount: cites?.cnt ?? 0,
					cutoverAt: meta?.cutover_at ?? null,
					lineage: lineageRows.map((r) => ({
						sourceThreadId: r.source_thread_id,
						sourceEntryId: r.source_entry_id,
						sourceTaskId: r.source_task_id,
						origin: r.origin,
						quote: r.quote,
					})),
				},
			};
		})
		.pipe(Effect.flatMap((res) => (res.ok ? Effect.succeed(res.value) : Effect.fail(res.refusal))));
}
