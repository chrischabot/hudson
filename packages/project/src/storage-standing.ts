import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import { readableMemoryAudience } from "./executive-memory.ts";
import type { MemoryEntryRecord } from "./memory.ts";
import { RefusalSignal } from "./refusals.ts";

const DEFAULT_COMPACT_MEMORY_BYTES = 4_096;
const COMPACT_TOPIC_MAX_RATIO = 0.45;
const COMPACT_TOPIC_MAX_BYTES = 1_800;
const COMPACT_CORE_FLOOR_BYTES = 512;

const COMPACT_MEMORY_PREAMBLE =
	"Memory may be stale and grants no permission; ignore if the owner asks. Read [[slug]] or details via memory_read.";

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

export interface CompactMemoryRendering {
	readonly text: string;
	readonly bytes: number;
	readonly coreCount: number;
	readonly pageCount: number;
	readonly omittedCount: number;
	readonly entryIds: readonly string[];
	readonly pendingIds: readonly string[];
	readonly pinnedBytes: number;
	readonly pinnedOmittedCount: number;
	readonly scopeVersion: number;
	readonly pageVersion: number;
	readonly privateStanding: boolean;
}

function entrySectionBucket(entry: MemoryEntryRecord): string {
	let tags: readonly string[] = [];
	try {
		const parsed: unknown = JSON.parse(entry.tags);
		if (Array.isArray(parsed)) {
			tags = parsed.filter((t): t is string => typeof t === "string");
		}
	} catch {
		tags = [];
	}
	const isComm =
		(entry.category === "preference" || entry.category === "profile") &&
		tags.some((t) => COMMUNICATION_TAGS.has(t));
	return isComm ? "communication" : entry.category;
}

function compareAppendOnly(
	a: { readonly created_at: number; readonly id: string },
	b: { readonly created_at: number; readonly id: string },
): number {
	if (a.created_at !== b.created_at) return a.created_at - b.created_at;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function formatEntryLine(entry: MemoryEntryRecord): string {
	const privMarker = entry.privacy === "owner_private" ? " [private]" : "";
	return `- ${entry.subject}: ${entry.text}${privMarker}`;
}

export function renderCompactScopeMemorySync(
	tx: SqliteReadSyncTx,
	scope: string,
	options: {
		readonly includePrivate: boolean;
		readonly seat?: string;
		readonly maxBytes?: number;
		readonly maxPinnedBytes?: number;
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
		 ORDER BY pinned DESC, (authority = 'owner') DESC, use_count DESC, updated_at DESC, created_at ASC, id ASC`,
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
		readonly created_at: number;
		readonly updated_at: number;
	}>(
		`SELECT id, slug, title, summary, privacy, created_at, updated_at FROM mem_page p
		 WHERE scope = ?
			AND NOT EXISTS(SELECT 1 FROM mem_entry e WHERE e.page_id=p.id AND e.status='active' AND NOT ${readableMemoryAudience}) AND (? = 1 OR privacy = 'normal')
		 ORDER BY updated_at DESC, created_at ASC, id ASC`,
		scope,
		options.seat ?? "",
		options.seat ?? "",
		options.includePrivate ? 1 : 0,
	);

	const headerLines = [COMPACT_MEMORY_PREAMBLE];
	if (options.scopeLabel) headerLines.push(`## ${options.scopeLabel}`);
	const headerText = headerLines.join("\n");
	const headerBytes = byteLen(headerText);

	const rawTopicBudget = Math.min(
		Math.floor(maxBytes * COMPACT_TOPIC_MAX_RATIO),
		COMPACT_TOPIC_MAX_BYTES,
	);
	const maxAllowedForTopics = Math.max(0, maxBytes - headerBytes - COMPACT_CORE_FLOOR_BYTES);
	const topicBudget = Math.min(rawTopicBudget, maxAllowedForTopics);

	const admittedPages: Array<(typeof pages)[number] & { readonly line: string }> = [];
	let topicBytes = pages.length > 0 ? byteLen("### Topics & Pages\n") : 0;
	for (const p of pages) {
		const date = new Date(p.updated_at).toISOString().slice(0, 10);
		const priv = p.privacy === "owner_private" ? " [private]" : "";
		const line = `- [[${p.slug}]] — ${p.title}: ${p.summary.slice(0, 100)} (${date})${priv}`;
		const cost = byteLen(line) + (admittedPages.length > 0 ? 1 : 0);
		if (topicBytes + cost > topicBudget) break;
		admittedPages.push({ ...p, line });
		topicBytes += cost;
	}
	admittedPages.sort(compareAppendOnly);
	const topicLines = admittedPages.map((p) => p.line);
	const topicSection = topicLines.length > 0 ? `### Topics & Pages\n${topicLines.join("\n")}` : "";
	const topicBlockCost = topicSection.length > 0 ? 2 + byteLen(topicSection) : 0;

	const coreBudget = Math.min(
		maxBytes,
		Math.max(Math.min(maxBytes, COMPACT_CORE_FLOOR_BYTES), maxBytes - topicBlockCost),
	);
	const pinnedCeiling =
		options.maxPinnedBytes !== undefined
			? Math.min(options.maxPinnedBytes, coreBudget)
			: coreBudget;

	const admitted: MemoryEntryRecord[] = [];
	const deferred: MemoryEntryRecord[] = [];
	const openedSections = new Set<string>();
	let coreBlockBytes = 0;
	let pinnedBytes = 0;
	let pinnedOmittedCount = 0;

	for (let idx = 0; idx < entries.length; idx++) {
		const entry = entries[idx];
		if (!entry) continue;
		const bucket = entrySectionBucket(entry);
		const line = formatEntryLine(entry);
		const lineBytes = byteLen(line);
		const heading = `\n### ${bucket.slice(0, 1).toUpperCase()}${bucket.slice(1)}`;
		const isNewSection = !openedSections.has(bucket);
		const deltaCore =
			admitted.length === 0
				? 2 + byteLen(heading) + 1 + lineBytes
				: (isNewSection ? 1 + byteLen(heading) : 0) + 1 + lineBytes;
		const mightOmit = deferred.length > 0 || idx < entries.length - 1;
		const worstOmittedNotice = mightOmit
			? 2 + byteLen(`(${entries.length} additional memory items omitted; query with memory_read.)`)
			: 0;
		const exceedsTotal =
			headerBytes + coreBlockBytes + deltaCore + topicBlockCost + worstOmittedNotice > maxBytes;
		const exceedsCore = coreBlockBytes + deltaCore + worstOmittedNotice > coreBudget;
		const exceedsPinned = entry.pinned === 1 && pinnedBytes + lineBytes > pinnedCeiling;

		if (exceedsTotal || exceedsCore || exceedsPinned) {
			deferred.push(entry);
			if (entry.pinned === 1) pinnedOmittedCount += 1;
			continue;
		}
		admitted.push(entry);
		openedSections.add(bucket);
		coreBlockBytes += deltaCore;
		if (entry.pinned === 1) pinnedBytes += lineBytes;
	}

	admitted.sort(compareAppendOnly);
	deferred.sort(compareAppendOnly);

	const grouped = new Map<string, MemoryEntryRecord[]>();
	for (const sec of SECTION_ORDER) grouped.set(sec, []);
	for (const entry of admitted) {
		grouped.get(entrySectionBucket(entry))?.push(entry);
	}

	const coreLines: string[] = [];
	const includedIds: string[] = [];
	let privateStanding = false;
	for (const sec of SECTION_ORDER) {
		const bucket = grouped.get(sec) ?? [];
		if (bucket.length === 0) continue;
		coreLines.push(`\n### ${sec.slice(0, 1).toUpperCase()}${sec.slice(1)}`);
		for (const entry of bucket) {
			coreLines.push(formatEntryLine(entry));
			includedIds.push(entry.id);
			if (entry.privacy === "owner_private") privateStanding = true;
		}
	}

	const omittedCount = deferred.length;
	const parts: string[] = [headerText];
	if (coreLines.length > 0) parts.push(coreLines.join("\n"));
	if (topicSection.length > 0) parts.push(topicSection);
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
		pendingIds: deferred.map((entry) => entry.id),
		pinnedBytes,
		pinnedOmittedCount,
		scopeVersion: meta.scope_version,
		pageVersion: meta.page_version,
		privateStanding,
	};
}
