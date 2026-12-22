const MEMORY_AUTONOMY_GRACE_MS = 15 * 60_000;

type MemoryInspectorClass = "directive" | "note";
type MemoryInspectorAuthor = "human" | "agent" | "dreamer";
type MemoryInspectorStanding = "as_left" | "verified" | "candidate" | "superseded" | "reverted";
type MemoryInspectorStatus = "active" | "retired" | "forgotten";
export type MemoryInspectorFilter = "all" | "directive" | "note" | "pending" | "retired";

export interface MemoryInspectorSourceSpan {
	readonly sourceHome: string;
	readonly threadId: string;
	readonly entrySeq: number;
	readonly entryDigest?: string;
}

export interface MemoryInspectorEntry {
	readonly id: string;
	readonly scope: string;
	readonly subject: string;
	readonly text: string;
	readonly category: string;
	readonly entryClass: MemoryInspectorClass;
	readonly authorKind: MemoryInspectorAuthor;
	readonly standing: MemoryInspectorStanding;
	readonly status: MemoryInspectorStatus;
	readonly revision: number;
	readonly replacesId?: string | null;
	readonly supersededById?: string | null;
	readonly candidateAtMs?: number | null;
	readonly graceUntilMs?: number | null;
	readonly decidedAtMs?: number | null;
	readonly citeCount: number;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
	readonly sourceSpans: readonly MemoryInspectorSourceSpan[];
}

export interface MemoryProposalCard {
	readonly entryId: string;
	readonly scope: string;
	readonly subject: string;
	readonly preview: string;
	readonly standing: "candidate" | "reverted";
	readonly candidateAtMs: number | null;
	readonly graceUntilMs: number | null;
	readonly sourceSpans: readonly MemoryInspectorSourceSpan[];
}

export interface MemoryDreamReportView {
	readonly passId: string;
	readonly scope: string;
	readonly finishedAtMs: number;
	readonly processedThreads: number;
	readonly writtenNotes: number;
	readonly droppedItems: number;
	readonly waitingProposals: number;
	readonly summary: string;
	readonly halfLabels: readonly string[];
}

export interface MemoryInspectorState {
	readonly scope: string;
	readonly filter: MemoryInspectorFilter;
	readonly search: string;
	readonly selectedEntryId: string | null;
	readonly entries: readonly MemoryInspectorEntry[];
	readonly proposals: readonly MemoryProposalCard[];
	readonly dreamReport: MemoryDreamReportView | null;
	readonly dreamDrawerOpen: boolean;
	readonly nowMs: number;
	readonly autonomous: boolean;
}

function isProposalDueForHuman(
	candidateAtMs: number | null,
	graceUntilMs: number | null,
	nowMs: number,
	autonomous = true,
): boolean {
	if (!autonomous) return true;
	const dueAt =
		graceUntilMs ?? (candidateAtMs === null ? 0 : candidateAtMs + MEMORY_AUTONOMY_GRACE_MS);
	return dueAt <= nowMs;
}

export function visibleProposalCards(
	proposals: readonly MemoryProposalCard[],
	nowMs: number,
	autonomous = true,
): readonly MemoryProposalCard[] {
	return proposals
		.filter(
			(card) =>
				card.standing === "reverted" ||
				isProposalDueForHuman(card.candidateAtMs, card.graceUntilMs, nowMs, autonomous),
		)
		.sort((a, b) => {
			const at = a.candidateAtMs ?? 0;
			const bt = b.candidateAtMs ?? 0;
			return at !== bt ? at - bt : a.entryId.localeCompare(b.entryId);
		});
}

export function canPromoteMemoryEntry(entry: MemoryInspectorEntry): boolean {
	return entry.status === "active" && entry.entryClass !== "directive";
}

export function canRevertMemoryEntry(entry: MemoryInspectorEntry): boolean {
	if (entry.status === "forgotten" || entry.standing === "reverted") return false;
	return entry.authorKind !== "human" || entry.replacesId != null || entry.supersededById != null;
}

export function filterMemoryEntries(
	entries: readonly MemoryInspectorEntry[],
	filter: MemoryInspectorFilter,
	search: string,
): readonly MemoryInspectorEntry[] {
	const query = search.trim().toLowerCase();
	const filtered = entries.filter((entry) => {
		if (entry.status === "forgotten") return false;
		if (filter === "directive" && !(entry.entryClass === "directive" && entry.status === "active"))
			return false;
		if (filter === "note" && !(entry.entryClass === "note" && entry.status === "active"))
			return false;
		if (filter === "pending" && entry.standing !== "candidate" && entry.standing !== "reverted")
			return false;
		if (
			filter === "retired" &&
			entry.status !== "retired" &&
			entry.standing !== "superseded" &&
			entry.standing !== "reverted"
		)
			return false;
		if (!query) return true;
		return `${entry.id} ${entry.subject} ${entry.text} ${entry.category}`
			.toLowerCase()
			.includes(query);
	});
	return [...filtered].sort((a, b) => {
		if (a.entryClass !== b.entryClass) return a.entryClass === "directive" ? -1 : 1;
		if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
		return a.id.localeCompare(b.id);
	});
}

export function countMemoryInspectorSections(
	entries: readonly MemoryInspectorEntry[],
	proposals: readonly MemoryProposalCard[],
	nowMs: number,
	autonomous = true,
) {
	let directives = 0;
	let notes = 0;
	let retired = 0;
	for (const entry of entries) {
		if (entry.status === "forgotten") continue;
		if (entry.status === "active") {
			if (entry.entryClass === "directive") directives += 1;
			else notes += 1;
		} else {
			retired += 1;
		}
	}
	return {
		directives,
		notes,
		retired,
		pending: visibleProposalCards(proposals, nowMs, autonomous).length,
	};
}
