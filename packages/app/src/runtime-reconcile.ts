import type { TranscriptEntry } from "@hudson/client";
import type { TranscriptRow } from "@hudson/shared/conversation";

const utf8Encoder = new TextEncoder();

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
		return false;
	}
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i += 1) {
			if (!sameValue(a[i], b[i])) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;
	if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
	const recA = a;
	const recB = b;
	let definedA = 0;
	for (const key of Object.keys(recA)) {
		const valA = recA[key];
		if (valA === undefined) continue;
		definedA += 1;
		if (!Object.hasOwn(recB, key) || !sameValue(valA, recB[key])) {
			return false;
		}
	}
	let definedB = 0;
	for (const key of Object.keys(recB)) {
		if (recB[key] !== undefined) definedB += 1;
	}
	return definedA === definedB;
}

export function reconcileTranscriptRows(
	prevRows: readonly TranscriptRow[],
	nextRows: readonly TranscriptRow[],
): {
	readonly rows: readonly TranscriptRow[];
	readonly changedKeys: readonly string[];
} {
	const prevByKey = new Map<string, TranscriptRow>();
	for (const row of prevRows) {
		prevByKey.set(row.key, row);
	}
	const changedKeys: string[] = [];
	const rows = nextRows.map((nextRow) => {
		const prevRow = prevByKey.get(nextRow.key);
		if (prevRow !== undefined && (prevRow === nextRow || sameValue(prevRow, nextRow))) {
			return prevRow;
		}
		changedKeys.push(nextRow.key);
		return nextRow;
	});
	return { rows, changedKeys };
}

function collectRowDependencies(
	row: TranscriptRow,
	entryById: ReadonlyMap<number, TranscriptEntry>,
): readonly string[] {
	const deps = new Set<string>();
	if (row.turn?.startsWith("user:")) {
		deps.add(`opener:${row.turn.slice(5)}`);
	}
	if ("entryId" in row && typeof row.entryId === "number") {
		const entry = entryById.get(row.entryId);
		if (entry !== undefined) {
			if (entry.kind === "assistant") {
				if (entry.openerEntryId !== undefined) deps.add(`opener:${entry.openerEntryId}`);
				if (entry.toolCalls) {
					for (const tc of entry.toolCalls) {
						deps.add(`call:${tc.callId}`);
						if (tc.taskId !== undefined) deps.add(`task:${tc.taskId}`);
						if (tc.interactionId !== undefined) deps.add(`interaction:${tc.interactionId}`);
					}
				}
			} else if (entry.kind === "tool_call") {
				deps.add(`call:${entry.callId}`);
				if (entry.openerEntryId !== undefined) deps.add(`opener:${entry.openerEntryId}`);
				if (entry.taskId !== undefined) deps.add(`task:${entry.taskId}`);
				if (entry.interactionId !== undefined) deps.add(`interaction:${entry.interactionId}`);
			} else if (entry.kind === "update_plan") {
				deps.add(`plan:${entry.planRevision}`);
			}
		}
	}
	if (row.kind === "response") {
		for (const block of row.blocks) {
			if (block.kind === "steps") {
				for (const step of block.steps) {
					if ("callId" in step && typeof step.callId === "string") {
						deps.add(`call:${step.callId}`);
					}
				}
			}
		}
	}
	return Array.from(deps);
}

export function createProjectionReconcileState() {
	const residentEntries = new Map<
		number,
		{ readonly entry: TranscriptEntry; readonly bytes: number }
	>();
	let residentBytesSum = 0;
	let prevEntryById = new Map<number, TranscriptEntry>();
	const depsByKey = new Map<string, readonly string[]>();
	let prevLastAnsweredKey: string | null = null;
	let prevLastFailedRunEndKey: string | null = null;

	const updateResidentWindow = (entries: readonly TranscriptEntry[]): number => {
		const nextIds = new Set<number>();
		for (const entry of entries) {
			nextIds.add(entry.entryId);
			const existing = residentEntries.get(entry.entryId);
			if (existing !== undefined && existing.entry === entry) {
				continue;
			}
			const bytes = utf8Encoder.encode(JSON.stringify(entry)).byteLength;
			if (existing !== undefined) {
				residentBytesSum -= existing.bytes;
			}
			residentBytesSum += bytes;
			residentEntries.set(entry.entryId, { entry, bytes });
		}
		for (const [entryId, record] of residentEntries) {
			if (!nextIds.has(entryId)) {
				residentBytesSum -= record.bytes;
				residentEntries.delete(entryId);
			}
		}
		return entries.length === 0 ? 2 : 2 + (entries.length - 1) + residentBytesSum;
	};

	const reconcileWindowRows = (
		prevRows: readonly TranscriptRow[],
		nextRows: readonly TranscriptRow[],
		windowEntries: readonly TranscriptEntry[],
		options: {
			readonly fullReconcile: boolean;
			readonly incomingEntries: readonly TranscriptEntry[];
			readonly impactedKeys: readonly string[];
		},
	): readonly TranscriptRow[] => {
		const currentEntryById = new Map<number, TranscriptEntry>();
		for (const entry of windowEntries) {
			currentEntryById.set(entry.entryId, entry);
		}
		if (prevRows.length === 0) {
			const nextDeps = new Map<string, readonly string[]>();
			let nextLastAnsweredKey: string | null = null;
			let nextLastFailedRunEndKey: string | null = null;
			for (const row of nextRows) {
				if (row.kind === "response" && !row.streaming) {
					nextLastAnsweredKey = row.key;
				} else if (row.kind === "notice" && row.noticeKind === "run-end" && row.canContinue) {
					nextLastFailedRunEndKey = row.key;
				}
				nextDeps.set(row.key, collectRowDependencies(row, currentEntryById));
			}
			depsByKey.clear();
			for (const [k, v] of nextDeps) depsByKey.set(k, v);
			prevEntryById = currentEntryById;
			prevLastAnsweredKey = nextLastAnsweredKey;
			prevLastFailedRunEndKey = nextLastFailedRunEndKey;
			return nextRows;
		}

		const prevByKey = new Map<string, TranscriptRow>();
		for (const row of prevRows) {
			prevByKey.set(row.key, row);
		}
		const dirtyEntryIds = new Set<number>();
		let hasNewAssistantOrRunEnd = false;
		let hasNewRunEnd = false;
		for (const entry of options.incomingEntries) {
			dirtyEntryIds.add(entry.entryId);
			if (entry.kind === "assistant") {
				hasNewAssistantOrRunEnd = true;
			} else if (entry.kind === "hudson.run_end") {
				hasNewAssistantOrRunEnd = true;
				hasNewRunEnd = true;
			}
		}
		const dirtyImpacted = new Set(options.impactedKeys);
		const hasPlanImpact = options.impactedKeys.some((k) => k.startsWith("plan:"));

		const nextDeps = new Map<string, readonly string[]>();
		let nextLastAnsweredKey: string | null = null;
		let nextLastFailedRunEndKey: string | null = null;

		const rows = nextRows.map((nextRow) => {
			const prevRow = prevByKey.get(nextRow.key);
			let resolved: TranscriptRow;
			if (prevRow === undefined) {
				resolved = nextRow;
			} else if (prevRow === nextRow) {
				resolved = prevRow;
			} else if (options.fullReconcile) {
				resolved = sameValue(prevRow, nextRow) ? prevRow : nextRow;
			} else if (
				nextRow.kind === "earlier" ||
				nextRow.kind === "later" ||
				nextRow.kind === "gap" ||
				nextRow.kind === "day-divider" ||
				nextRow.kind === "unread-marker"
			) {
				resolved = sameValue(prevRow, nextRow) ? prevRow : nextRow;
			} else {
				const entryId =
					"entryId" in nextRow && typeof nextRow.entryId === "number" ? nextRow.entryId : undefined;
				const entryDirty =
					entryId !== undefined &&
					(dirtyEntryIds.has(entryId) ||
						prevEntryById.get(entryId) !== currentEntryById.get(entryId));
				const footerRetryFlip = hasNewAssistantOrRunEnd && nextRow.key === prevLastAnsweredKey;
				const runEndContinueFlip = hasNewRunEnd && nextRow.key === prevLastFailedRunEndKey;
				const planImpact = hasPlanImpact && nextRow.key.startsWith("plan:");
				const rowDeps = depsByKey.get(nextRow.key);
				const depImpacted = rowDeps?.some((dep) => dirtyImpacted.has(dep));
				if (entryDirty || footerRetryFlip || runEndContinueFlip || planImpact || depImpacted) {
					resolved = sameValue(prevRow, nextRow) ? prevRow : nextRow;
				} else {
					resolved = prevRow;
				}
			}
			if (resolved.kind === "response" && !resolved.streaming) {
				nextLastAnsweredKey = resolved.key;
			} else if (
				resolved.kind === "notice" &&
				resolved.noticeKind === "run-end" &&
				resolved.canContinue
			) {
				nextLastFailedRunEndKey = resolved.key;
			}
			const existingDeps = resolved === prevRow ? depsByKey.get(resolved.key) : undefined;
			nextDeps.set(
				resolved.key,
				existingDeps ?? collectRowDependencies(resolved, currentEntryById),
			);
			return resolved;
		});

		depsByKey.clear();
		for (const [k, v] of nextDeps) depsByKey.set(k, v);
		prevEntryById = currentEntryById;
		prevLastAnsweredKey = nextLastAnsweredKey;
		prevLastFailedRunEndKey = nextLastFailedRunEndKey;
		return rows;
	};

	return {
		updateResidentWindow,
		reconcileWindowRows,
	};
}
