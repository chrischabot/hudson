import {
	type AttachmentView,
	type Block,
	compareSelectionEndpoints,
	type InteractionStatus,
	type LeftBoundarySummary,
	type LogicalSelection,
	orderedSelectionRange,
	type RightBoundarySummary,
	type RightSideEvidence,
	type ToolStep,
	type TranscriptRow,
	type TwoSidedDepSummary,
} from "@hudson/shared/conversation";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ProjectionError } from "./errors.ts";
import {
	interactionNoticeText,
	planNoticeText,
	type RunEndOutcome,
	runEndNotice,
} from "./notice-text.ts";
import { projectToolCall } from "./tool-call-rows.ts";
import type { ToolCallEvidence } from "./tool-steps.ts";

const SELECTION_PIN_EXTRA_ROWS = 240;
const SELECTION_PIN_EXTRA_BYTES = 4 * 1024 * 1024;
const OVERSIZED_TAIL_CHUNK_CHARS = 20_000;
const OVERSIZED_TAIL_CHUNK_BYTES = 64 * 1024;

export type TranscriptEntry =
	| {
			readonly entryId: number;
			readonly kind: "user";
			readonly createdAt: number;
			readonly text: string;
			readonly authorName?: string;
			readonly attachments?: readonly AttachmentView[];
	  }
	| {
			readonly entryId: number;
			readonly kind: "assistant";
			readonly createdAt: number;
			readonly text: string;
			readonly ran?: string;
			readonly streaming?: boolean;
			readonly openerEntryId?: number;
			readonly toolCalls?: readonly {
				readonly callId: string;
				readonly toolName: string;
				readonly input: unknown;
				readonly taskId?: number;
				readonly interactionId?: string;
			}[];
	  }
	| {
			readonly entryId: number;
			readonly kind: "tool_call";
			readonly createdAt: number;
			readonly callId: string;
			readonly toolName: string;
			readonly input: unknown;
			readonly openerEntryId?: number;
			readonly taskId?: number;
			readonly interactionId?: string;
	  }
	| {
			readonly entryId: number;
			readonly kind: "tool_result";
			readonly createdAt: number;
			readonly callId: string;
			readonly ok: boolean;
			readonly summary: string;
			readonly output: string;
			readonly details?: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly entryId: number;
			readonly kind: "hudson.run_end";
			readonly createdAt: number;
			readonly openerEntryId: number;
			readonly outcome: RunEndOutcome;
			readonly cause?: string;
			readonly reason?: string;
			readonly filesChanged: number;
			readonly taskId?: number;
	  }
	| {
			readonly entryId: number;
			readonly kind: "interaction_notice";
			readonly createdAt: number;
			readonly interactionId: string;
			readonly outcome: InteractionStatus;
			readonly label: string;
	  }
	| {
			readonly entryId: number;
			readonly kind: "update_plan";
			readonly createdAt: number;
			readonly planRevision: number;
			readonly title: string;
			readonly summary: string;
	  }
	| {
			readonly entryId: number;
			readonly kind: "reset";
			readonly createdAt: number;
			readonly reason: string;
	  }
	| {
			readonly entryId: number;
			readonly kind: "compaction";
			readonly createdAt: number;
			readonly label: string;
			readonly inFlight?: boolean;
	  }
	| {
			readonly entryId: number;
			readonly kind: "wake";
			readonly createdAt: number;
			readonly title: string;
			readonly body: string;
	  };

interface EntrySegment {
	readonly startEntryId: number;
	readonly endEntryId: number;
	readonly entries: readonly TranscriptEntry[];
}

export interface MissingHistoryHole {
	readonly afterEntryId: number;
	readonly beforeEntryId: number;
	readonly offline?: boolean;
}

interface ConversationTranscriptState {
	readonly conversationId: string;
	readonly historyGeneration: number;
	readonly segments: readonly EntrySegment[];
	readonly holes: readonly MissingHistoryHole[];
}

function mergeSortedEntries(
	existing: readonly TranscriptEntry[],
	incoming: readonly TranscriptEntry[],
): TranscriptEntry[] {
	const byId = new Map<number, TranscriptEntry>();
	for (const e of existing) byId.set(e.entryId, e);
	for (const e of incoming) byId.set(e.entryId, e);
	return Array.from(byId.values()).sort((a, b) => a.entryId - b.entryId);
}

export class ConversationTranscript {
	readonly conversationId: string;
	#historyGeneration: number;
	#segments: EntrySegment[] = [];
	#holes: MissingHistoryHole[] = [];

	constructor(conversationId: string, historyGeneration = 1) {
		this.conversationId = conversationId;
		this.#historyGeneration = historyGeneration;
	}

	get historyGeneration(): number {
		return this.#historyGeneration;
	}

	snapshot(): ConversationTranscriptState {
		return {
			conversationId: this.conversationId,
			historyGeneration: this.#historyGeneration,
			segments: this.#segments.map((s) => ({ ...s, entries: [...s.entries] })),
			holes: this.#holes.map((h) => ({ ...h })),
		};
	}

	merge(entries: readonly TranscriptEntry[]): void {
		if (entries.length === 0) return;
		const sorted = mergeSortedEntries([], entries);
		const first = sorted[0];
		const last = sorted[sorted.length - 1];
		if (!first || !last) return;
		const newSeg: EntrySegment = {
			startEntryId: first.entryId,
			endEntryId: last.entryId,
			entries: sorted,
		};
		this.#insertSegment(newSeg);
	}

	loadEarlier(
		entries: readonly TranscriptEntry[],
		hasGapBeforeExisting: boolean,
		offline = false,
	): void {
		if (entries.length === 0) return;
		const sorted = mergeSortedEntries([], entries);
		const first = sorted[0];
		const last = sorted[sorted.length - 1];
		if (!first || !last) return;
		const earliestExisting = this.#segments[0]?.startEntryId;
		if (
			hasGapBeforeExisting &&
			earliestExisting !== undefined &&
			last.entryId < earliestExisting - 1
		) {
			this.#holes.push({
				afterEntryId: last.entryId,
				beforeEntryId: earliestExisting,
				offline,
			});
			this.#segments.unshift({
				startEntryId: first.entryId,
				endEntryId: last.entryId,
				entries: sorted,
			});
			this.#normalizeSegments();
			return;
		}
		this.merge(sorted);
	}

	fillGap(afterEntryId: number, beforeEntryId: number, entries: readonly TranscriptEntry[]): void {
		this.#holes = this.#holes.filter(
			(h) => !(h.afterEntryId === afterEntryId && h.beforeEntryId === beforeEntryId),
		);
		this.merge(entries);
	}

	markHole(afterEntryId: number, beforeEntryId: number, offline = true): void {
		if (
			!this.#holes.some((h) => h.afterEntryId === afterEntryId && h.beforeEntryId === beforeEntryId)
		) {
			this.#holes.push({ afterEntryId, beforeEntryId, offline });
			this.#holes.sort((a, b) => a.afterEntryId - b.afterEntryId);
		}
	}

	rewindTo(headEntryId: number): number {
		this.#historyGeneration += 1;
		const nextSegments: EntrySegment[] = [];
		for (const seg of this.#segments) {
			const kept = seg.entries.filter((e) => e.entryId <= headEntryId);
			if (kept.length === 0) continue;
			const first = kept[0] as TranscriptEntry;
			const last = kept[kept.length - 1] as TranscriptEntry;
			nextSegments.push({
				startEntryId: first.entryId,
				endEntryId: last.entryId,
				entries: kept,
			});
		}
		this.#segments = nextSegments;
		this.#holes = this.#holes.filter((h) => h.beforeEntryId <= headEntryId);
		return this.#historyGeneration;
	}

	allEntries(): readonly TranscriptEntry[] {
		return this.#segments.flatMap((s) => s.entries);
	}

	#insertSegment(seg: EntrySegment): void {
		this.#segments.push(seg);
		this.#normalizeSegments();
	}

	#normalizeSegments(): void {
		this.#segments.sort((a, b) => a.startEntryId - b.startEntryId);
		const merged: EntrySegment[] = [];
		for (const seg of this.#segments) {
			const prev = merged[merged.length - 1];
			if (!prev) {
				merged.push(seg);
				continue;
			}
			const hasExplicitHole = this.#holes.some(
				(h) => h.afterEntryId >= prev.endEntryId && h.beforeEntryId <= seg.startEntryId,
			);
			if (!hasExplicitHole && seg.startEntryId <= prev.endEntryId + 1) {
				const combined = mergeSortedEntries(prev.entries, seg.entries);
				const first = combined[0] as TranscriptEntry;
				const last = combined[combined.length - 1] as TranscriptEntry;
				merged[merged.length - 1] = {
					startEntryId: first.entryId,
					endEntryId: last.entryId,
					entries: combined,
				};
			} else {
				merged.push(seg);
			}
		}
		this.#segments = merged;
	}
}

function localizedDayKey(timestampMs: number): string {
	const d = new Date(timestampMs);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

interface BuildRowsOptions {
	readonly lastVisitedAt?: number;
	readonly holes?: readonly MissingHistoryHole[];
}

type ToolResultEvidence = ToolCallEvidence;

interface WindowRightBoundarySummary extends RightBoundarySummary {
	readonly settledCalls: Readonly<Record<string, ToolResultEvidence>>;
}

interface RightResolutionMaps {
	readonly settledCalls: ReadonlyMap<string, ToolResultEvidence>;
	readonly settledOpeners: ReadonlyMap<number, RightSideEvidence>;
	readonly settledTasks: ReadonlyMap<number, RightSideEvidence>;
	readonly settledInteractions: ReadonlyMap<string, RightSideEvidence>;
	readonly hasNewerAnsweredResponse: boolean;
	readonly latestPlanRevision: number | null;
}

interface TwoSidedDepIndexOptions {
	readonly conversationId: string;
	readonly historyGeneration: number;
	readonly maxResidentKeys?: number;
}

interface IndexedEntryMeta {
	readonly entryId: number;
	readonly kind: TranscriptEntry["kind"];
	readonly createdAt: number;
	readonly dayKey: string;
	readonly streaming?: boolean;
	readonly openerEntryId?: number;
	readonly callId?: string;
	readonly callIds?: readonly string[];
	readonly taskId?: number;
	readonly interactionId?: string;
	readonly ok?: boolean;
	readonly toolSummary?: string;
	readonly toolDetails?: Readonly<Record<string, unknown>>;
	readonly outcome?: "answered" | "interrupted" | "failed";
	readonly filesChanged?: number;
	readonly interactionOutcome?: InteractionStatus;
	readonly planRevision?: number;
	readonly inFlight?: boolean;
}

function toIndexedEntryMeta(entry: TranscriptEntry): IndexedEntryMeta {
	const base = {
		entryId: entry.entryId,
		kind: entry.kind,
		createdAt: entry.createdAt,
		dayKey: localizedDayKey(entry.createdAt),
	};
	switch (entry.kind) {
		case "assistant":
			return {
				...base,
				...(entry.streaming !== undefined ? { streaming: entry.streaming } : {}),
				...(entry.openerEntryId !== undefined ? { openerEntryId: entry.openerEntryId } : {}),
				...(entry.toolCalls && entry.toolCalls.length > 0
					? { callIds: entry.toolCalls.map((call) => call.callId) }
					: {}),
			};
		case "tool_call":
			return {
				...base,
				callId: entry.callId,
				...(entry.openerEntryId !== undefined ? { openerEntryId: entry.openerEntryId } : {}),
				...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
				...(entry.interactionId !== undefined ? { interactionId: entry.interactionId } : {}),
			};
		case "tool_result":
			return {
				...base,
				callId: entry.callId,
				ok: entry.ok,
				toolSummary: entry.summary,
				...(entry.details !== undefined ? { toolDetails: entry.details } : {}),
			};
		case "hudson.run_end":
			return {
				...base,
				openerEntryId: entry.openerEntryId,
				outcome: entry.outcome,
				filesChanged: entry.filesChanged,
				...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
			};
		case "interaction_notice":
			return {
				...base,
				interactionId: entry.interactionId,
				interactionOutcome: entry.outcome,
			};
		case "update_plan":
			return {
				...base,
				planRevision: entry.planRevision,
			};
		case "compaction":
			return {
				...base,
				...(entry.inFlight !== undefined ? { inFlight: entry.inFlight } : {}),
			};
		default:
			return base;
	}
}

interface WindowLeftBoundarySummary extends LeftBoundarySummary {
	readonly unreadMarkerEmittedBeforeLo?: boolean;
	readonly knownCallIdsBeforeLo?: readonly string[];
}

interface WindowTwoSidedDepSummary extends TwoSidedDepSummary {
	readonly left: WindowLeftBoundarySummary;
	readonly right: WindowRightBoundarySummary;
}

interface EvictedLeftPrefix {
	lastEntryId: number | null;
	activeOpenerKey: string | null;
	latestResetEntryId: number | null;
	priorLocalizedDayKey: string | null;
	activeRunTurnKey: string | null;
	compactionInFlight: boolean;
	maxUnreadCandidateCreatedAt: number | null;
	maxUnreadCandidateEntryId: number | null;
	knownCallIds: Set<string>;
}

function emptyEvictedPrefix(): EvictedLeftPrefix {
	return {
		lastEntryId: null,
		activeOpenerKey: null,
		latestResetEntryId: null,
		priorLocalizedDayKey: null,
		activeRunTurnKey: null,
		compactionInFlight: false,
		maxUnreadCandidateCreatedAt: null,
		maxUnreadCandidateEntryId: null,
		knownCallIds: new Set<string>(),
	};
}

export class TwoSidedDepIndex {
	readonly conversationId: string;
	#historyGeneration: number;
	#dependencyRevision = 0;
	readonly #maxResidentKeys: number;
	readonly #toolOutputs = new Map<number, string>();
	#toolOutputBytes = 0;
	#sortedMeta: IndexedEntryMeta[] = [];
	#evictedPrefix: EvictedLeftPrefix = emptyEvictedPrefix();
	readonly #settledCalls = new Map<string, RightSideEvidence>();
	readonly #settledOpeners = new Map<number, RightSideEvidence>();
	readonly #settledTasks = new Map<number, RightSideEvidence>();
	readonly #settledInteractions = new Map<string, RightSideEvidence>();
	#latestPlanRevision: number | null = null;
	#holes: readonly MissingHistoryHole[] = [];

	constructor(options: TwoSidedDepIndexOptions) {
		this.conversationId = options.conversationId;
		this.#historyGeneration = options.historyGeneration;
		this.#maxResidentKeys = Math.max(1, options.maxResidentKeys ?? 4_096);
	}

	get historyGeneration(): number {
		return this.#historyGeneration;
	}

	get dependencyRevision(): number {
		return this.#dependencyRevision;
	}

	get residentMetaCount(): number {
		return this.#sortedMeta.length;
	}

	bumpGeneration(nextGeneration: number, pruneAfterEntryId?: number): void {
		this.#historyGeneration = nextGeneration;
		for (const id of this.#toolOutputs.keys()) {
			if (pruneAfterEntryId === undefined || id > pruneAfterEntryId) this.#forgetToolOutput(id);
		}
		this.#dependencyRevision += 1;
		if (pruneAfterEntryId !== undefined) {
			const cut = this.#lowerBound(pruneAfterEntryId + 1);
			if (cut < this.#sortedMeta.length) {
				this.#sortedMeta.length = cut;
			}
			this.#rebuildRightIndex();
		} else {
			this.#sortedMeta = [];
			this.#evictedPrefix = emptyEvictedPrefix();
			this.#settledCalls.clear();
			this.#settledOpeners.clear();
			this.#settledTasks.clear();
			this.#settledInteractions.clear();
			this.#latestPlanRevision = null;
		}
	}

	setHoles(holes: readonly MissingHistoryHole[]): void {
		this.#holes = [...holes].sort((a, b) => a.afterEntryId - b.afterEntryId);
		this.#dependencyRevision += 1;
	}

	ingest(entries: readonly TranscriptEntry[]): readonly string[] {
		const impactedKeys = new Set<string>();
		for (const entry of entries) {
			this.#forgetToolOutput(entry.entryId);
			if (entry.kind === "tool_result") this.#cacheToolOutput(entry.entryId, entry.output);
			const meta = toIndexedEntryMeta(entry);
			this.#insertSortedMeta(meta);
			this.#indexRightMeta(meta, impactedKeys);
		}
		if (entries.length > 0) {
			this.#dependencyRevision += 1;
		}
		return Array.from(impactedKeys);
	}

	summarizeWindow(
		windowStartEntryId: number,
		windowEndEntryId: number,
		lastVisitedAt?: number,
	): WindowTwoSidedDepSummary {
		const left = this.#computeLeftBoundary(windowStartEntryId, lastVisitedAt);
		const right = this.#computeRightBoundary(windowStartEntryId, windowEndEntryId, left);
		return {
			conversationId: this.conversationId,
			historyGeneration: this.#historyGeneration,
			windowStartEntryId,
			windowEndEntryId,
			dependencyRevision: this.#dependencyRevision,
			left,
			right,
		};
	}

	#forgetToolOutput(id: number): void {
		const output = this.#toolOutputs.get(id);
		if (output === undefined) return;
		this.#toolOutputBytes -= output.length * 2;
		this.#toolOutputs.delete(id);
	}

	#cacheToolOutput(id: number, output: string): void {
		const bytes = output.length * 2;
		const budget = 2 * 1024 * 1024;
		if (bytes > budget) return;
		for (const oldest of this.#toolOutputs.keys()) {
			if (this.#toolOutputBytes + bytes <= budget) break;
			this.#forgetToolOutput(oldest);
		}
		this.#toolOutputs.set(id, output);
		this.#toolOutputBytes += bytes;
	}

	#lowerBound(targetEntryId: number): number {
		let lo = 0;
		let hi = this.#sortedMeta.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			const item = this.#sortedMeta[mid];
			if (item && item.entryId < targetEntryId) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		return lo;
	}

	#insertSortedMeta(meta: IndexedEntryMeta): void {
		const len = this.#sortedMeta.length;
		const last = len > 0 ? this.#sortedMeta[len - 1] : undefined;
		if (last === undefined || meta.entryId > last.entryId) {
			this.#sortedMeta.push(meta);
		} else if (meta.entryId === last.entryId) {
			this.#sortedMeta[len - 1] = meta;
		} else {
			const idx = this.#lowerBound(meta.entryId);
			const atIdx = this.#sortedMeta[idx];
			if (atIdx && atIdx.entryId === meta.entryId) {
				this.#sortedMeta[idx] = meta;
			} else {
				this.#sortedMeta.splice(idx, 0, meta);
			}
		}
		while (this.#sortedMeta.length > this.#maxResidentKeys) {
			const evicted = this.#sortedMeta.shift();
			if (evicted) {
				this.#forgetToolOutput(evicted.entryId);
				this.#foldIntoEvictedPrefix(evicted);
			}
		}
	}

	#foldIntoEvictedPrefix(meta: IndexedEntryMeta): void {
		const prev = this.#evictedPrefix.lastEntryId;
		if (
			prev !== null &&
			this.#holes.some((h) => h.afterEntryId >= prev && h.beforeEntryId <= meta.entryId)
		) {
			this.#evictedPrefix.activeOpenerKey = null;
			this.#evictedPrefix.activeRunTurnKey = null;
			this.#evictedPrefix.compactionInFlight = false;
			this.#evictedPrefix.knownCallIds.clear();
		}
		this.#evictedPrefix.priorLocalizedDayKey = meta.dayKey;
		if (meta.kind === "assistant" || meta.kind === "wake") {
			if (
				this.#evictedPrefix.maxUnreadCandidateCreatedAt === null ||
				meta.createdAt > this.#evictedPrefix.maxUnreadCandidateCreatedAt
			) {
				this.#evictedPrefix.maxUnreadCandidateCreatedAt = meta.createdAt;
				this.#evictedPrefix.maxUnreadCandidateEntryId = meta.entryId;
			}
		}
		if (meta.kind === "user") {
			this.#evictedPrefix.activeOpenerKey = `user:${meta.entryId}`;
			this.#evictedPrefix.activeRunTurnKey = `turn:${meta.entryId}`;
		} else if (meta.kind === "assistant" && meta.callIds !== undefined) {
			for (const callId of meta.callIds) this.#evictedPrefix.knownCallIds.add(callId);
		} else if (meta.kind === "tool_call" && meta.callId !== undefined) {
			this.#evictedPrefix.knownCallIds.add(meta.callId);
		} else if (meta.kind === "reset") {
			this.#evictedPrefix.latestResetEntryId = meta.entryId;
			this.#evictedPrefix.activeOpenerKey = null;
			this.#evictedPrefix.activeRunTurnKey = null;
			this.#evictedPrefix.compactionInFlight = false;
			this.#evictedPrefix.knownCallIds.clear();
		} else if (meta.kind === "compaction") {
			this.#evictedPrefix.compactionInFlight = Boolean(meta.inFlight);
		} else if (meta.kind === "hudson.run_end") {
			this.#evictedPrefix.activeRunTurnKey = null;
		}
		this.#evictedPrefix.lastEntryId = meta.entryId;
	}

	#indexRightMeta(meta: IndexedEntryMeta, impactedKeys?: Set<string>): void {
		if (meta.kind === "tool_result" && meta.callId !== undefined) {
			const evidence: RightSideEvidence = {
				callId: meta.callId,
				toolStatus: meta.ok ? "output-available" : "output-error",
				...(meta.toolSummary !== undefined ? { toolSummary: meta.toolSummary } : {}),
				settledByEntryId: meta.entryId,
			};
			this.#touchLru(this.#settledCalls, meta.callId, evidence);
			impactedKeys?.add(`call:${meta.callId}`);
		} else if (meta.kind === "hudson.run_end" && meta.openerEntryId !== undefined) {
			const evidence: RightSideEvidence = {
				openerEntryId: meta.openerEntryId,
				...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
				runEnded: true,
				...(meta.filesChanged !== undefined ? { filesChanged: meta.filesChanged } : {}),
				settledByEntryId: meta.entryId,
			};
			this.#touchLru(this.#settledOpeners, meta.openerEntryId, evidence);
			impactedKeys?.add(`opener:${meta.openerEntryId}`);
			if (meta.taskId !== undefined) {
				this.#touchLru(this.#settledTasks, meta.taskId, evidence);
				impactedKeys?.add(`task:${meta.taskId}`);
			}
		} else if (
			meta.kind === "interaction_notice" &&
			meta.interactionId !== undefined &&
			meta.interactionOutcome !== undefined
		) {
			const evidence: RightSideEvidence = {
				interactionId: meta.interactionId,
				interactionOutcome: meta.interactionOutcome,
				settledByEntryId: meta.entryId,
			};
			this.#touchLru(this.#settledInteractions, meta.interactionId, evidence);
			impactedKeys?.add(`interaction:${meta.interactionId}`);
		} else if (meta.kind === "update_plan" && meta.planRevision !== undefined) {
			if (this.#latestPlanRevision === null || meta.planRevision > this.#latestPlanRevision) {
				this.#latestPlanRevision = meta.planRevision;
				impactedKeys?.add(`plan:${meta.planRevision}`);
			}
		}
	}

	#computeLeftBoundary(
		windowStartEntryId: number,
		lastVisitedAt?: number,
	): WindowLeftBoundarySummary {
		let activeOpenerKey: string | null = this.#evictedPrefix.activeOpenerKey;
		let latestResetEntryId: number | null = this.#evictedPrefix.latestResetEntryId;
		let priorLocalizedDayKey: string | null = this.#evictedPrefix.priorLocalizedDayKey;
		let unreadMarkerEmittedBeforeLo =
			lastVisitedAt !== undefined &&
			this.#evictedPrefix.maxUnreadCandidateCreatedAt !== null &&
			this.#evictedPrefix.maxUnreadCandidateCreatedAt > lastVisitedAt;
		let stickyFirstUnreadEntryId: number | null = unreadMarkerEmittedBeforeLo
			? this.#evictedPrefix.maxUnreadCandidateEntryId
			: null;
		let activeRunTurnKey: string | null = this.#evictedPrefix.activeRunTurnKey;
		let compactionInFlight = this.#evictedPrefix.compactionInFlight;
		let crossedHole = false;
		const knownCallIds = new Set<string>(this.#evictedPrefix.knownCallIds);

		const startIdx = this.#lowerBound(windowStartEntryId);
		const firstWindowEntryId = this.#sortedMeta[startIdx]?.entryId ?? windowStartEntryId;

		let prevEntryId: number | null = this.#evictedPrefix.lastEntryId;
		for (let i = 0; i < startIdx; i++) {
			const entry = this.#sortedMeta[i];
			if (!entry) continue;
			if (prevEntryId !== null) {
				const priorId = prevEntryId;
				if (
					this.#holes.some((h) => h.afterEntryId >= priorId && h.beforeEntryId <= entry.entryId)
				) {
					// invariant(BP05-2.3): clear active opener/run and known calls across real missing-history holes so orphan-tool semantics match
					activeOpenerKey = null;
					activeRunTurnKey = null;
					compactionInFlight = false;
					knownCallIds.clear();
				}
			}
			priorLocalizedDayKey = entry.dayKey;
			if (
				lastVisitedAt !== undefined &&
				!unreadMarkerEmittedBeforeLo &&
				entry.createdAt > lastVisitedAt &&
				(entry.kind === "assistant" || entry.kind === "wake")
			) {
				unreadMarkerEmittedBeforeLo = true;
				stickyFirstUnreadEntryId = entry.entryId;
			}
			if (entry.kind === "user") {
				activeOpenerKey = `user:${entry.entryId}`;
				activeRunTurnKey = `turn:${entry.entryId}`;
			} else if (entry.kind === "tool_call" && entry.callId !== undefined) {
				knownCallIds.add(entry.callId);
			} else if (entry.kind === "reset") {
				latestResetEntryId = entry.entryId;
				activeOpenerKey = null;
				activeRunTurnKey = null;
				compactionInFlight = false;
				knownCallIds.clear();
			} else if (entry.kind === "compaction") {
				compactionInFlight = Boolean(entry.inFlight);
			} else if (entry.kind === "hudson.run_end") {
				activeRunTurnKey = null;
			}
			prevEntryId = entry.entryId;
		}

		if (
			prevEntryId !== null &&
			this.#holes.some(
				(h) => h.afterEntryId >= prevEntryId && h.beforeEntryId <= firstWindowEntryId,
			)
		) {
			activeOpenerKey = null;
			activeRunTurnKey = null;
			compactionInFlight = false;
			knownCallIds.clear();
			crossedHole = true;
		}

		return {
			activeOpenerKey,
			latestResetEntryId,
			priorLocalizedDayKey,
			stickyFirstUnreadEntryId,
			activeRunTurnKey,
			compactionInFlight,
			crossedHole,
			unreadMarkerEmittedBeforeLo,
			knownCallIdsBeforeLo: Array.from(knownCallIds),
		};
	}

	#computeRightBoundary(
		windowStartEntryId: number,
		windowEndEntryId: number,
		left: LeftBoundarySummary,
	): WindowRightBoundarySummary {
		const windowCalls = new Set<string>();
		const windowOpeners = new Set<number>();
		const windowTasks = new Set<number>();
		const windowInteractions = new Set<string>();

		let currentOpenerId: number | undefined = left.activeOpenerKey?.startsWith("user:")
			? Number(left.activeOpenerKey.slice(5))
			: undefined;
		if (currentOpenerId !== undefined && Number.isFinite(currentOpenerId)) {
			windowOpeners.add(currentOpenerId);
		}

		const startIdx = this.#lowerBound(windowStartEntryId);
		const endExclusiveIdx = this.#lowerBound(windowEndEntryId + 1);
		let prevInWindow: number | null = null;
		for (let i = startIdx; i < endExclusiveIdx; i++) {
			const entry = this.#sortedMeta[i];
			if (!entry) continue;
			if (prevInWindow !== null) {
				const priorId = prevInWindow;
				if (
					this.#holes.some((h) => h.afterEntryId >= priorId && h.beforeEntryId <= entry.entryId)
				) {
					currentOpenerId = undefined;
				}
			}
			if (entry.kind === "user") {
				currentOpenerId = entry.entryId;
				windowOpeners.add(entry.entryId);
			} else if (entry.kind === "reset") {
				currentOpenerId = undefined;
			} else if (entry.kind === "assistant") {
				if (entry.callIds !== undefined) {
					for (const callId of entry.callIds) windowCalls.add(callId);
				}
				const resolvedOpener = entry.openerEntryId ?? currentOpenerId;
				if (resolvedOpener !== undefined) windowOpeners.add(resolvedOpener);
			} else if (entry.kind === "tool_call") {
				if (entry.callId !== undefined) windowCalls.add(entry.callId);
				const resolvedOpener = entry.openerEntryId ?? currentOpenerId;
				if (resolvedOpener !== undefined) windowOpeners.add(resolvedOpener);
				if (entry.taskId !== undefined) windowTasks.add(entry.taskId);
				if (entry.interactionId !== undefined) windowInteractions.add(entry.interactionId);
			}
			prevInWindow = entry.entryId;
		}

		const settledCalls: Record<string, ToolResultEvidence> = {};
		const settledOpeners: Record<string, RightSideEvidence> = {};
		const settledTasks: Record<string, RightSideEvidence> = {};
		const settledInteractions: Record<string, RightSideEvidence> = {};
		let hasNewerAnsweredResponse = false;
		let latestPlanRevision: number | null = null;

		for (let i = endExclusiveIdx; i < this.#sortedMeta.length; i++) {
			const entry = this.#sortedMeta[i];
			if (!entry) continue;
			if (
				entry.kind === "tool_result" &&
				entry.callId !== undefined &&
				windowCalls.has(entry.callId)
			) {
				const toolOutput = this.#toolOutputs.get(entry.entryId);
				settledCalls[entry.callId] = {
					...(toolOutput !== undefined ? { toolOutput } : {}),
					...(entry.toolDetails !== undefined ? { toolDetails: entry.toolDetails } : {}),
					callId: entry.callId,
					toolStatus: entry.ok ? "output-available" : "output-error",
					...(entry.toolSummary !== undefined ? { toolSummary: entry.toolSummary } : {}),
					settledByEntryId: entry.entryId,
				};
			} else if (entry.kind === "hudson.run_end") {
				if (entry.openerEntryId !== undefined && windowOpeners.has(entry.openerEntryId)) {
					settledOpeners[String(entry.openerEntryId)] = {
						openerEntryId: entry.openerEntryId,
						...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
						runEnded: true,
						...(entry.filesChanged !== undefined ? { filesChanged: entry.filesChanged } : {}),
						settledByEntryId: entry.entryId,
					};
				}
				if (entry.taskId !== undefined && windowTasks.has(entry.taskId)) {
					settledTasks[String(entry.taskId)] = {
						taskId: entry.taskId,
						runEnded: true,
						...(entry.filesChanged !== undefined ? { filesChanged: entry.filesChanged } : {}),
						settledByEntryId: entry.entryId,
					};
				}
			} else if (
				entry.kind === "assistant" ||
				entry.kind === "user" ||
				entry.kind === "tool_call"
			) {
				hasNewerAnsweredResponse = true;
			} else if (
				entry.kind === "interaction_notice" &&
				entry.interactionId !== undefined &&
				entry.interactionOutcome !== undefined &&
				windowInteractions.has(entry.interactionId)
			) {
				settledInteractions[entry.interactionId] = {
					interactionId: entry.interactionId,
					interactionOutcome: entry.interactionOutcome,
					settledByEntryId: entry.entryId,
				};
			} else if (entry.kind === "update_plan" && entry.planRevision !== undefined) {
				if (latestPlanRevision === null || entry.planRevision > latestPlanRevision) {
					latestPlanRevision = entry.planRevision;
				}
			}
		}

		return {
			hasNewerAnsweredResponse,
			latestPlanRevision,
			settledCalls,
			settledOpeners,
			settledTasks,
			settledInteractions,
		};
	}

	#rebuildRightIndex(): void {
		this.#settledCalls.clear();
		this.#settledOpeners.clear();
		this.#settledTasks.clear();
		this.#settledInteractions.clear();
		this.#latestPlanRevision = null;
		for (const meta of this.#sortedMeta) {
			this.#indexRightMeta(meta);
		}
	}

	#touchLru<K, V>(map: Map<K, V>, key: K, value: V): void {
		map.delete(key);
		map.set(key, value);
		if (map.size > this.#maxResidentKeys) {
			const oldest = map.keys().next();
			if (!oldest.done) map.delete(oldest.value);
		}
	}
}

function collectRightMapsFromEntries(
	entries: readonly TranscriptEntry[],
	fromIndex: number,
	rightBoundary?: WindowRightBoundarySummary,
): RightResolutionMaps {
	const settledCalls = new Map<string, ToolResultEvidence>();
	const settledOpeners = new Map<number, RightSideEvidence>();
	const settledTasks = new Map<number, RightSideEvidence>();
	const settledInteractions = new Map<string, RightSideEvidence>();
	const hasNewerAnsweredResponse = rightBoundary?.hasNewerAnsweredResponse ?? false;
	let latestPlanRevision = rightBoundary?.latestPlanRevision ?? null;

	if (rightBoundary) {
		for (const [k, v] of Object.entries(rightBoundary.settledCalls)) settledCalls.set(k, v);
		for (const [k, v] of Object.entries(rightBoundary.settledOpeners)) {
			settledOpeners.set(Number(k), v);
		}
		for (const [k, v] of Object.entries(rightBoundary.settledTasks)) {
			settledTasks.set(Number(k), v);
		}
		for (const [k, v] of Object.entries(rightBoundary.settledInteractions)) {
			settledInteractions.set(k, v);
		}
	}

	for (let i = fromIndex; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.kind === "tool_result") {
			settledCalls.set(entry.callId, {
				callId: entry.callId,
				toolStatus: entry.ok ? "output-available" : "output-error",
				toolSummary: entry.summary,
				toolOutput: entry.output,
				...(entry.details !== undefined ? { toolDetails: entry.details } : {}),
				settledByEntryId: entry.entryId,
			});
		} else if (entry.kind === "hudson.run_end") {
			settledOpeners.set(entry.openerEntryId, {
				openerEntryId: entry.openerEntryId,
				...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
				runEnded: true,
				filesChanged: entry.filesChanged,
				settledByEntryId: entry.entryId,
			});
			if (entry.taskId !== undefined) {
				settledTasks.set(entry.taskId, {
					taskId: entry.taskId,
					runEnded: true,
					filesChanged: entry.filesChanged,
					settledByEntryId: entry.entryId,
				});
			}
		} else if (entry.kind === "interaction_notice") {
			settledInteractions.set(entry.interactionId, {
				interactionId: entry.interactionId,
				interactionOutcome: entry.outcome,
				settledByEntryId: entry.entryId,
			});
		} else if (entry.kind === "update_plan") {
			if (latestPlanRevision === null || entry.planRevision > latestPlanRevision) {
				latestPlanRevision = entry.planRevision;
			}
		}
	}

	return {
		settledCalls,
		settledOpeners,
		settledTasks,
		settledInteractions,
		hasNewerAnsweredResponse,
		latestPlanRevision,
	};
}

function buildRowsCore(
	slice: readonly TranscriptEntry[],
	left: WindowLeftBoundarySummary,
	rightBoundary: WindowRightBoundarySummary | undefined,
	options: BuildRowsOptions = {},
): readonly TranscriptRow[] {
	const rows: TranscriptRow[] = [];
	const holes = options.holes ?? [];
	const rightMaps = collectRightMapsFromEntries(slice, 0, rightBoundary);

	let activeOpenerKey: string | null = left.activeOpenerKey;
	let priorDayKey: string | null = left.priorLocalizedDayKey;
	let unreadEmitted =
		left.unreadMarkerEmittedBeforeLo === true || left.stickyFirstUnreadEntryId !== null;
	const seenCallIds = new Set<string>(left.knownCallIdsBeforeLo ?? []);
	const lastAnsweredEntryId = (() => {
		if (rightMaps.hasNewerAnsweredResponse) return Number.POSITIVE_INFINITY;
		let latest = -1;
		for (const e of slice) {
			const answer = e.kind === "assistant" && !e.streaming && !e.toolCalls?.length;
			if (answer) latest = e.entryId;
			else if (e.kind === "user" || e.kind === "tool_call" || e.kind === "assistant")
				latest = Number.POSITIVE_INFINITY;
		}
		return latest;
	})();
	let lastFailedRunEndId = -1;
	if (!rightMaps.hasNewerAnsweredResponse)
		for (const e of slice) {
			if (e.kind === "hudson.run_end") lastFailedRunEndId = e.outcome === "failed" ? e.entryId : -1;
			else if (e.kind === "user" || e.kind === "tool_call" || e.kind === "assistant")
				lastFailedRunEndId = -1;
		}

	let prevEntryId: number | null = null;
	for (const entry of slice) {
		let matchingHole: MissingHistoryHole | undefined;
		if (prevEntryId !== null) {
			const priorId = prevEntryId;
			matchingHole = holes.find(
				(h) => h.afterEntryId >= priorId && h.beforeEntryId <= entry.entryId,
			);
		} else if (left.crossedHole) {
			for (let i = holes.length - 1; i >= 0; i--) {
				const candidate = holes[i];
				if (candidate && candidate.beforeEntryId <= entry.entryId) {
					matchingHole = candidate;
					break;
				}
			}
		}
		if (matchingHole) {
			activeOpenerKey = null;
			seenCallIds.clear();
			rows.push({
				kind: "gap",
				key: `gap:${matchingHole.afterEntryId}:${matchingHole.beforeEntryId}`,
				turn: null,
				at: entry.createdAt,
				after: matchingHole.afterEntryId,
				upTo: matchingHole.beforeEntryId,
				loading: false,
				...(matchingHole.offline !== undefined ? { offline: matchingHole.offline } : {}),
			});
		}

		const dayKey = localizedDayKey(entry.createdAt);
		if (priorDayKey !== null && dayKey !== priorDayKey) {
			rows.push({
				kind: "day-divider",
				key: `day:${dayKey}`,
				turn: null,
				dayKey,
				label: dayKey,
				at: entry.createdAt,
			});
		}
		priorDayKey = dayKey;

		if (
			!unreadEmitted &&
			options.lastVisitedAt !== undefined &&
			entry.createdAt > options.lastVisitedAt &&
			(entry.kind === "assistant" || entry.kind === "wake")
		) {
			unreadEmitted = true;
			rows.push({
				kind: "unread-marker",
				key: `unread:${entry.entryId}`,
				turn: null,
				entryId: entry.entryId,
				unreadCount: 1,
				at: entry.createdAt,
			});
		}

		switch (entry.kind) {
			case "user": {
				activeOpenerKey = `user:${entry.entryId}`;
				rows.push({
					kind: "user",
					key: `user:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					author: {
						kind: "owner",
						deviceId: "owner-device",
						...(entry.authorName !== undefined ? { deviceName: entry.authorName } : {}),
					},
					text: entry.text,
					attachments: entry.attachments ? [...entry.attachments] : [],
					status: "placed",
					delivery: "start",
					anchor: true,
				});
				break;
			}
			case "assistant": {
				const openerId =
					entry.openerEntryId ??
					(activeOpenerKey?.startsWith("user:") ? Number(activeOpenerKey.slice(5)) : undefined);
				const openerEvidence =
					openerId !== undefined ? rightMaps.settledOpeners.get(openerId) : undefined;
				const isStreaming = Boolean(entry.streaming) && !openerEvidence?.runEnded;
				const isLatestAnswered = !isStreaming && entry.entryId >= lastAnsweredEntryId;
				const files = Array.from({ length: openerEvidence?.filesChanged ?? 0 }, (_, idx) => ({
					path: `file-${idx + 1}`,
					status: "modified" as const,
					additions: 0,
					deletions: 0,
				}));
				const blocks: Block[] = [];
				if (entry.text.length > 0 || !entry.toolCalls || entry.toolCalls.length === 0) {
					blocks.push({
						kind: "text",
						key: `text:${entry.entryId}`,
						markdown: entry.text,
						state: isStreaming ? "streaming" : "done",
					});
				}
				if (entry.toolCalls && entry.toolCalls.length > 0) {
					const steps: ToolStep[] = [];
					const extraBlocks: Block[] = [];
					for (const call of entry.toolCalls) {
						seenCallIds.add(call.callId);
						const projected = projectToolCall(call, rightMaps, openerEvidence?.runEnded);
						steps.push(projected.step);
						extraBlocks.push(...projected.extraBlocks);
					}
					blocks.push({ kind: "steps", key: `steps:${entry.entryId}`, steps }, ...extraBlocks);
				}
				const footer = !isStreaming
					? {
							copyText: entry.text,
							sources: [],
							files,
							canRetry: isLatestAnswered,
							canFork: true,
							canRewind: true,
						}
					: undefined;
				rows.push({
					kind: "response",
					key: `resp:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					streaming: isStreaming,
					model: entry.ran ?? "standard",
					final: !isStreaming,
					blocks,
					...(footer !== undefined ? { footer } : {}),
				});
				break;
			}
			case "tool_call": {
				seenCallIds.add(entry.callId);
				const callOpener =
					entry.openerEntryId ??
					(activeOpenerKey?.startsWith("user:") ? Number(activeOpenerKey.slice(5)) : undefined);
				const projected = projectToolCall(
					entry,
					rightMaps,
					callOpener !== undefined && rightMaps.settledOpeners.get(callOpener)?.runEnded,
				);
				const live = projected.step.state === "input-available";
				rows.push({
					kind: "response",
					key: `tool:${entry.callId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					streaming: live,
					model: "standard",
					final: !live,
					blocks: [
						{ kind: "steps", key: `steps:${entry.callId}`, steps: [projected.step] },
						...projected.extraBlocks,
					],
				});
				break;
			}
			case "tool_result": {
				if (!seenCallIds.has(entry.callId) && activeOpenerKey === null) {
					rows.push({
						kind: "notice",
						key: `orphan:${entry.callId}:${entry.entryId}`,
						turn: null,
						entryId: entry.entryId,
						at: entry.createdAt,
						noticeKind: "info",
						tone: entry.ok ? "info" : "warning",
						text: `Orphan tool result (${entry.callId}): ${entry.summary}`,
					});
				}
				break;
			}
			case "hudson.run_end": {
				const notice = runEndNotice(entry.outcome, entry.cause, entry.reason);
				if (notice)
					rows.push({
						kind: "notice",
						key: `run-end:${entry.entryId}`,
						turn: activeOpenerKey,
						entryId: entry.entryId,
						at: entry.createdAt,
						noticeKind: "run-end",
						tone: notice.tone,
						text: notice.text,
						...(entry.reason !== undefined ? { reason: entry.reason } : {}),
						...(notice.retryable && entry.entryId === lastFailedRunEndId
							? { canContinue: true }
							: {}),
					});
				break;
			}
			case "interaction_notice": {
				rows.push({
					kind: "notice",
					key: `interaction:${entry.interactionId}:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					noticeKind: "system",
					tone: entry.outcome === "answered" ? "info" : "warning",
					text: interactionNoticeText(entry.label, entry.outcome),
				});
				break;
			}
			case "update_plan": {
				const isLatestPlan =
					rightMaps.latestPlanRevision === null ||
					entry.planRevision >= rightMaps.latestPlanRevision;
				rows.push({
					kind: "notice",
					key: `plan:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					noticeKind: "info",
					tone: "info",
					text: planNoticeText(entry.title, isLatestPlan),
				});
				break;
			}
			case "reset": {
				activeOpenerKey = null;
				seenCallIds.clear();
				rows.push({
					kind: "reset",
					key: `reset:${entry.entryId}`,
					turn: null,
					entryId: entry.entryId,
					at: entry.createdAt,
					reason: entry.reason,
				});
				break;
			}
			case "compaction": {
				rows.push({
					kind: "compaction",
					key: `compaction:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					summary: entry.label,
					state: entry.inFlight ? "running" : "done",
				});
				break;
			}
			case "wake": {
				rows.push({
					kind: "wake",
					key: `wake:${entry.entryId}`,
					turn: activeOpenerKey,
					entryId: entry.entryId,
					at: entry.createdAt,
					anchor: true,
					cause: "event_batch",
					title: entry.title,
					groups: [
						{
							id: `wake-group:${entry.entryId}`,
							source: "system",
							severity: "info",
							title: entry.body,
							uri: `hudson://wake/${entry.entryId}`,
						},
					],
				});
				break;
			}
		}

		prevEntryId = entry.entryId;
	}

	return rows;
}

export function buildRowsFullHistory(
	allEntries: readonly TranscriptEntry[],
	options: BuildRowsOptions = {},
): readonly TranscriptRow[] {
	const sorted = [...allEntries].sort((a, b) => a.entryId - b.entryId);
	const emptyLeft: WindowLeftBoundarySummary = {
		activeOpenerKey: null,
		latestResetEntryId: null,
		priorLocalizedDayKey: null,
		stickyFirstUnreadEntryId: null,
		activeRunTurnKey: null,
		compactionInFlight: false,
		crossedHole: false,
		unreadMarkerEmittedBeforeLo: false,
		knownCallIdsBeforeLo: [],
	};
	return buildRowsCore(sorted, emptyLeft, undefined, options);
}

export function buildRowsWindowed(
	windowEntries: readonly TranscriptEntry[],
	depSummary: WindowTwoSidedDepSummary,
	options: BuildRowsOptions = {},
): readonly TranscriptRow[] {
	const sorted = [...windowEntries].sort((a, b) => a.entryId - b.entryId);
	return buildRowsCore(sorted, depSummary.left, depSummary.right, options);
}

interface HistoryFence {
	readonly sourceHostId: string;
	readonly placementEpoch: number;
	readonly conversationId: string;
	readonly historyGeneration: number;
}

interface EntryPageRequest {
	readonly fence: HistoryFence;
	readonly direction: "before" | "after";
	readonly exclusiveEntryId: number;
	readonly limit: number;
}

interface EntryPageResult {
	readonly fence: HistoryFence;
	readonly entries: readonly TranscriptEntry[];
	readonly hasMore: boolean;
}

interface FencedHistoryLoaderService {
	readonly currentFence: () => Effect.Effect<HistoryFence>;
	readonly loadBeforeInclusive: (
		inclusiveEntryId: number,
		limit: number,
	) => Effect.Effect<readonly TranscriptEntry[], ProjectionError>;
	readonly loadAfterInclusive: (
		inclusiveEntryId: number,
		limit: number,
	) => Effect.Effect<readonly TranscriptEntry[], ProjectionError>;
	readonly loadThrough: (
		targetEntryId: number,
		pageLimit: number,
	) => Effect.Effect<readonly TranscriptEntry[], ProjectionError>;
	readonly onRewind: (headEntryId: number) => Effect.Effect<HistoryFence>;
	readonly updatePlacement: (hostId: string, placementEpoch: number) => Effect.Effect<HistoryFence>;
	readonly cachedEntries: () => Effect.Effect<readonly TranscriptEntry[]>;
}

export function createFencedHistoryLoader(
	initialFence: HistoryFence,
	fetchPage: (req: EntryPageRequest) => Effect.Effect<EntryPageResult, ProjectionError>,
): Effect.Effect<FencedHistoryLoaderService> {
	return Effect.gen(function* () {
		const fenceRef = yield* Ref.make(initialFence);
		const cacheRef = yield* Ref.make<Map<number, TranscriptEntry>>(new Map());

		const sameFence = (a: HistoryFence, b: HistoryFence): boolean =>
			a.sourceHostId === b.sourceHostId &&
			a.placementEpoch === b.placementEpoch &&
			a.conversationId === b.conversationId &&
			a.historyGeneration === b.historyGeneration;

		const runDirectional = (
			direction: "before" | "after",
			inclusiveEntryId: number,
			limit: number,
		): Effect.Effect<readonly TranscriptEntry[], ProjectionError> =>
			Effect.gen(function* () {
				const startFence = yield* Ref.get(fenceRef);
				// invariant(BP05-2.3): inclusive-to-exclusive conversion for thread.entries before/after paging
				const exclusiveEntryId =
					direction === "before" ? inclusiveEntryId + 1 : Math.max(0, inclusiveEntryId - 1);
				const page = yield* fetchPage({
					fence: startFence,
					direction,
					exclusiveEntryId,
					limit,
				});
				const currentFence = yield* Ref.get(fenceRef);
				if (!sameFence(currentFence, startFence) || !sameFence(page.fence, currentFence)) {
					return yield* Effect.fail(
						new ProjectionError({
							code: "fenced_page",
							message: "History page discarded due to fence mismatch",
							conversationId: currentFence.conversationId,
						}),
					);
				}
				const sorted = [...page.entries].sort((a, b) => a.entryId - b.entryId);
				yield* Ref.update(cacheRef, (m) => {
					const next = new Map(m);
					for (const e of sorted) next.set(e.entryId, e);
					return next;
				});
				return sorted;
			});

		return {
			currentFence: () => Ref.get(fenceRef),
			loadBeforeInclusive: (id, limit) => runDirectional("before", id, limit),
			loadAfterInclusive: (id, limit) => runDirectional("after", id, limit),
			loadThrough: (targetEntryId, pageLimit) =>
				Effect.gen(function* () {
					const collected = new Map<number, TranscriptEntry>();
					let cursor = Number.MAX_SAFE_INTEGER;
					while (true) {
						const currentCache = yield* Ref.get(cacheRef);
						if (currentCache.has(targetEntryId)) break;
						const minLoaded =
							currentCache.size > 0 ? Math.min(...Array.from(currentCache.keys())) : cursor;
						const nextCursor = minLoaded - 1;
						if (nextCursor < 0) break;
						const page = yield* runDirectional("before", nextCursor, pageLimit);
						if (page.length === 0) break;
						let progressed = false;
						for (const e of page) {
							if (!collected.has(e.entryId)) {
								collected.set(e.entryId, e);
								progressed = true;
							}
						}
						if (!progressed) {
							return yield* Effect.fail(
								new ProjectionError({
									code: "no_progress",
									message: `loadThrough made no progress reaching entry ${targetEntryId}`,
									conversationId: (yield* Ref.get(fenceRef)).conversationId,
								}),
							);
						}
						cursor = Math.min(...page.map((e) => e.entryId));
						if (cursor <= targetEntryId) break;
					}
					return Array.from(collected.values()).sort((a, b) => a.entryId - b.entryId);
				}),
			onRewind: (headEntryId) =>
				Effect.gen(function* () {
					const nextFence = yield* Ref.updateAndGet(fenceRef, (f) => ({
						...f,
						historyGeneration: f.historyGeneration + 1,
					}));
					yield* Ref.update(cacheRef, (m) => {
						const next = new Map<number, TranscriptEntry>();
						for (const [id, entry] of m) {
							if (id <= headEntryId) next.set(id, entry);
						}
						return next;
					});
					return nextFence;
				}),
			updatePlacement: (hostId, placementEpoch) =>
				Ref.updateAndGet(fenceRef, (f) => ({
					...f,
					sourceHostId: hostId,
					placementEpoch,
				})),
			cachedEntries: () =>
				Ref.get(cacheRef).pipe(
					Effect.map((m) => Array.from(m.values()).sort((a, b) => a.entryId - b.entryId)),
				),
		};
	});
}

interface SelectionPinState {
	readonly selection: LogicalSelection | null;
	readonly activeDrag: boolean;
	readonly extraPinnedRows: number;
	readonly extraPinnedBytes: number;
	readonly hostTakeoverActive: boolean;
}

interface SelectionCopyResult {
	readonly text: string;
	readonly partialCopy: boolean;
	readonly missingHoles: readonly MissingHistoryHole[];
}

interface SelectionControllerService {
	readonly state: SubscriptionRef.SubscriptionRef<SelectionPinState>;
	readonly setSelection: (selection: LogicalSelection | null) => Effect.Effect<void>;
	readonly extendDrag: (
		focus: LogicalSelection["focus"],
		spanRows: number,
		spanBytes: number,
	) => Effect.Effect<SelectionPinState>;
	readonly endDrag: () => Effect.Effect<void>;
	readonly invalidateGeneration: (nextGeneration: number) => Effect.Effect<void>;
	readonly copySelection: (
		readEntryRange: (
			startEntryId: number,
			endEntryId: number,
			signal: AbortSignal,
		) => Effect.Effect<
			{
				readonly entries: readonly { readonly entryId: number; readonly text: string }[];
				readonly holes: readonly MissingHistoryHole[];
			},
			ProjectionError
		>,
		signal?: AbortSignal,
	) => Effect.Effect<SelectionCopyResult, ProjectionError>;
}

export function createSelectionController(): Effect.Effect<SelectionControllerService> {
	return Effect.gen(function* () {
		const state = yield* SubscriptionRef.make<SelectionPinState>({
			selection: null,
			activeDrag: false,
			extraPinnedRows: 0,
			extraPinnedBytes: 0,
			hostTakeoverActive: false,
		});
		const latestGenerationRef = yield* Ref.make<number | null>(null);
		const activeCopyControllersRef = yield* Ref.make<Set<AbortController>>(new Set());

		return {
			state,
			setSelection: (selection) =>
				Effect.gen(function* () {
					if (selection !== null) {
						yield* Ref.update(latestGenerationRef, (prev) =>
							prev === null
								? selection.historyGeneration
								: Math.max(prev, selection.historyGeneration),
						);
					}
					yield* SubscriptionRef.update(state, (prev) => ({
						...prev,
						selection,
						...(selection === null
							? {
									activeDrag: false,
									extraPinnedRows: 0,
									extraPinnedBytes: 0,
									hostTakeoverActive: false,
								}
							: {}),
					}));
				}),
			extendDrag: (focus, spanRows, spanBytes) =>
				SubscriptionRef.modify(state, (prev) => {
					if (!prev.selection) return [prev, prev] as const;
					const direction =
						compareSelectionEndpoints(prev.selection.anchor, focus) <= 0 ? "forward" : "backward";
					const exceedsPin =
						spanRows > SELECTION_PIN_EXTRA_ROWS || spanBytes > SELECTION_PIN_EXTRA_BYTES;
					const next: SelectionPinState = {
						selection: { ...prev.selection, focus, direction },
						activeDrag: true,
						extraPinnedRows: Math.min(spanRows, SELECTION_PIN_EXTRA_ROWS),
						extraPinnedBytes: Math.min(spanBytes, SELECTION_PIN_EXTRA_BYTES),
						hostTakeoverActive: exceedsPin,
					};
					return [next, next] as const;
				}),
			endDrag: () =>
				SubscriptionRef.update(state, (prev) => ({
					...prev,
					activeDrag: false,
					extraPinnedRows: 0,
					extraPinnedBytes: 0,
				})),
			invalidateGeneration: (nextGeneration) =>
				Effect.gen(function* () {
					yield* Ref.set(latestGenerationRef, nextGeneration);
					const controllers = yield* Ref.getAndSet(activeCopyControllersRef, new Set());
					for (const c of controllers) {
						c.abort(new Error(`historyGeneration changed to ${nextGeneration}`));
					}
					yield* SubscriptionRef.update(state, (prev) =>
						prev.selection && prev.selection.historyGeneration !== nextGeneration
							? {
									selection: null,
									activeDrag: false,
									extraPinnedRows: 0,
									extraPinnedBytes: 0,
									hostTakeoverActive: false,
								}
							: prev,
					);
				}),
			copySelection: (readEntryRange, signal) =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					if (!cur.selection) {
						return { text: "", partialCopy: false, missingHoles: [] };
					}
					const startGen = cur.selection.historyGeneration;
					const genBefore = yield* Ref.get(latestGenerationRef);
					if (genBefore !== null && genBefore !== startGen) {
						return yield* Effect.fail(
							new ProjectionError({
								code: "generation_mismatch",
								message: `Selection copy aborted before read: expected generation ${startGen}, current ${genBefore}`,
							}),
						);
					}
					const { start, end } = orderedSelectionRange(cur.selection);
					const controller = new AbortController();
					const onAbort = () => controller.abort(signal?.reason);
					signal?.addEventListener("abort", onAbort, { once: true });
					yield* Ref.update(activeCopyControllersRef, (s) => {
						const next = new Set(s);
						next.add(controller);
						return next;
					});
					const cleanup = Effect.gen(function* () {
						signal?.removeEventListener("abort", onAbort);
						yield* Ref.update(activeCopyControllersRef, (s) => {
							if (!s.has(controller)) return s;
							const next = new Set(s);
							next.delete(controller);
							return next;
						});
					});
					const fetched = yield* Effect.ensuring(
						readEntryRange(start.entryId, end.entryId, controller.signal),
						cleanup,
					);
					const after = yield* SubscriptionRef.get(state);
					const genAfter = yield* Ref.get(latestGenerationRef);
					// invariant(BP05-2.3): recheck historyGeneration after async range read so a rewind/restore mid-copy never returns stale branch text
					if (
						(genAfter !== null && genAfter !== startGen) ||
						after.selection === null ||
						after.selection.historyGeneration !== startGen
					) {
						return yield* Effect.fail(
							new ProjectionError({
								code: "generation_mismatch",
								message: `Selection copy fenced: historyGeneration changed from ${startGen}`,
							}),
						);
					}
					const sorted = [...fetched.entries].sort((a, b) => a.entryId - b.entryId);
					const pieces: string[] = [];
					for (const item of sorted) {
						let segment = item.text;
						if (item.entryId === start.entryId && item.entryId === end.entryId) {
							segment = segment.slice(start.utf16Offset, end.utf16Offset);
						} else if (item.entryId === start.entryId) {
							segment = segment.slice(start.utf16Offset);
						} else if (item.entryId === end.entryId) {
							segment = segment.slice(0, end.utf16Offset);
						}
						pieces.push(segment);
					}
					return {
						text: pieces.join("\n"),
						partialCopy: fetched.holes.length > 0,
						missingHoles: fetched.holes,
					};
				}),
		};
	});
}

interface TailChunkCoordinate {
	readonly entryId: number;
	readonly chunkIndex: number;
	readonly utf16Offset: number;
	readonly lengthChars: number;
	readonly byteLength: number;
	readonly spilled: boolean;
}

interface SpilledChunkStore {
	readonly write: (key: string, text: string) => void;
	readonly read: (key: string) => string | undefined;
}

export function createMemoryChunkStore(): SpilledChunkStore {
	const map = new Map<string, string>();
	return {
		write: (k, v) => {
			map.set(k, v);
		},
		read: (k) => map.get(k),
	};
}

const utf8Enc = new TextEncoder();
let defaultTailScopeCounter = 0;

export class OversizedTailChunker {
	readonly conversationId: string;
	readonly historyGeneration: number;
	readonly entryId: number;
	readonly #spillScopePrefix: string;
	readonly #maxChunkChars: number;
	readonly #maxChunkBytes: number;
	readonly #maxResidentChunks: number;
	readonly #spill: SpilledChunkStore;
	readonly #chunks: {
		readonly coord: TailChunkCoordinate;
		residentText: string | null;
		spilledKey: string | null;
	}[] = [];
	#activeBuffer = "";
	#activeBytes = 0;
	#totalChars = 0;

	constructor(options: {
		readonly conversationId?: string;
		readonly historyGeneration?: number;
		readonly entryId: number;
		readonly spill: SpilledChunkStore;
		readonly maxChunkChars?: number;
		readonly maxChunkBytes?: number;
		readonly maxResidentChunks?: number;
	}) {
		const hasExplicitScope =
			options.conversationId !== undefined && options.historyGeneration !== undefined;
		if (hasExplicitScope) {
			this.conversationId = options.conversationId;
			this.historyGeneration = options.historyGeneration;
			this.#spillScopePrefix = `tail:${this.conversationId}:${this.historyGeneration}`;
		} else {
			const randomToken = mintUuidv7Sync();
			const scopeToken = `tail_scope_${randomToken}_${++defaultTailScopeCounter}`;
			this.conversationId = options.conversationId ?? scopeToken;
			this.historyGeneration = options.historyGeneration ?? 1;
			this.#spillScopePrefix =
				options.conversationId !== undefined
					? `tail:${this.conversationId}:${this.historyGeneration}:${scopeToken}`
					: `tail:${scopeToken}:${this.historyGeneration}`;
		}
		this.entryId = options.entryId;
		this.#spill = options.spill;
		this.#maxChunkChars = options.maxChunkChars ?? OVERSIZED_TAIL_CHUNK_CHARS;
		this.#maxChunkBytes = options.maxChunkBytes ?? OVERSIZED_TAIL_CHUNK_BYTES;
		this.#maxResidentChunks = options.maxResidentChunks ?? 2;
	}

	append(delta: string): void {
		let remaining = delta;
		while (remaining.length > 0) {
			const roomChars = Math.max(1, this.#maxChunkChars - this.#activeBuffer.length);
			const slice = remaining.slice(0, roomChars);
			const sliceBytes = utf8Enc.encode(slice).byteLength;
			if (
				this.#activeBuffer.length > 0 &&
				(this.#activeBuffer.length + slice.length > this.#maxChunkChars ||
					this.#activeBytes + sliceBytes > this.#maxChunkBytes)
			) {
				this.#settleActiveChunk();
				continue;
			}
			if (sliceBytes > this.#maxChunkBytes && slice.length > 1) {
				const half = Math.max(1, Math.floor(slice.length / 2));
				const smaller = remaining.slice(0, half);
				this.#activeBuffer += smaller;
				this.#activeBytes += utf8Enc.encode(smaller).byteLength;
				remaining = remaining.slice(half);
				if (
					this.#activeBuffer.length >= this.#maxChunkChars ||
					this.#activeBytes >= this.#maxChunkBytes
				) {
					this.#settleActiveChunk();
				}
				continue;
			}
			this.#activeBuffer += slice;
			this.#activeBytes += sliceBytes;
			remaining = remaining.slice(slice.length);
			if (
				this.#activeBuffer.length >= this.#maxChunkChars ||
				this.#activeBytes >= this.#maxChunkBytes
			) {
				this.#settleActiveChunk();
			}
		}
	}

	flush(): void {
		if (this.#activeBuffer.length > 0) {
			this.#settleActiveChunk();
		}
	}

	coordinates(): readonly TailChunkCoordinate[] {
		const out = this.#chunks.map((c) => c.coord);
		if (this.#activeBuffer.length > 0) {
			out.push({
				entryId: this.entryId,
				chunkIndex: this.#chunks.length,
				utf16Offset: this.#totalChars,
				lengthChars: this.#activeBuffer.length,
				byteLength: this.#activeBytes,
				spilled: false,
			});
		}
		return out;
	}

	residentBytes(): number {
		let total = this.#activeBytes;
		for (const c of this.#chunks) {
			if (c.residentText !== null) total += c.coord.byteLength;
		}
		return total;
	}

	readFullText(): string {
		const parts: string[] = [];
		for (const c of this.#chunks) {
			if (c.residentText !== null) parts.push(c.residentText);
			else if (c.spilledKey !== null) parts.push(this.#spill.read(c.spilledKey) ?? "");
		}
		if (this.#activeBuffer.length > 0) parts.push(this.#activeBuffer);
		return parts.join("");
	}

	#settleActiveChunk(): void {
		const chunkIndex = this.#chunks.length;
		const text = this.#activeBuffer;
		const byteLength = this.#activeBytes;
		const coord: TailChunkCoordinate = {
			entryId: this.entryId,
			chunkIndex,
			utf16Offset: this.#totalChars,
			lengthChars: text.length,
			byteLength,
			spilled: false,
		};
		this.#chunks.push({ coord, residentText: text, spilledKey: null });
		this.#totalChars += text.length;
		this.#activeBuffer = "";
		this.#activeBytes = 0;

		let residentCount = 0;
		for (let i = this.#chunks.length - 1; i >= 0; i--) {
			const item = this.#chunks[i];
			if (!item) continue;
			if (item.residentText !== null) {
				residentCount += 1;
				if (residentCount > this.#maxResidentChunks) {
					const spillKey = `${this.#spillScopePrefix}:${this.entryId}:${item.coord.chunkIndex}`;
					this.#spill.write(spillKey, item.residentText);
					item.residentText = null;
					item.spilledKey = spillKey;
					(item as { coord: TailChunkCoordinate }).coord = {
						...item.coord,
						spilled: true,
					};
				}
			}
		}
	}
}
