import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import {
	createRedactor,
	credentialRanges,
	diagnosticText,
	type RedactorService,
} from "@hudson/telemetry/redact";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const DREAM_ANALYST_CONCURRENCY = 3;
export const DREAM_ANALYSIS_TIMEOUT_MS = 600_000;
export const DREAM_SLICE_MAX_BYTES = 160_000;
export const DREAM_SLICE_MAX_ITEMS = 800;
const DREAM_TEXT_CLIP_CHARS = 6_000;
const DREAM_ARGUMENT_CLIP_CHARS = 600;
const DREAM_OUTPUT_HEAD_CHARS = 1_200;
const DREAM_OUTPUT_TAIL_CHARS = 400;
const DREAM_FINDINGS_OUTLINE_BYTES = 48_000;

export interface RawDreamSliceEntry {
	readonly seq: number;
	readonly kind: "user" | "assistant" | "tool_result" | "notice" | "system" | "other";
	readonly typed: boolean;
	readonly createdMs: number;
	readonly text?: string;
	readonly toolName?: string;
	readonly toolArguments?: unknown;
	readonly toolOutput?: string;
}

interface RedactedDreamSliceItem {
	readonly seq: number;
	readonly kind: RawDreamSliceEntry["kind"];
	readonly typed: boolean;
	readonly createdMs: number;
	readonly text: string;
	readonly toolName?: string;
	readonly toolArguments?: string;
	readonly toolOutput?: string;
}

export interface DreamThreadSlice {
	readonly scope: string;
	readonly threadId: string;
	readonly minSeq: number;
	readonly maxSeq: number;
	readonly items: readonly RedactedDreamSliceItem[];
	readonly validSeqs: ReadonlySet<number>;
	readonly typedBySeq: ReadonlyMap<number, boolean>;
	readonly totalBytes: number;
	readonly sliceText: string;
}

interface DreamAnalystRequest {
	readonly scope: string;
	readonly threadId: string;
	readonly forgetGeneration: number;
	readonly tools: readonly [];
	readonly sliceText: string;
	readonly sliceBytes: number;
	readonly validSeqs: readonly number[];
}

const RawMemoryFindingSchema = Schema.Struct({
	category: Schema.Literals(["profile", "preference", "decision", "knowledge", "lesson"]),
	subject: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
	text: Schema.NonEmptyString.check(Schema.isMaxLength(1_024)),
	citedSeqs: Schema.Array(Schema.Int.check(Schema.isGreaterThan(0))).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(32),
	),
	confidence: Schema.optionalKey(Schema.Finite),
});

const RawLearnedItemSchema = Schema.Struct({
	seq: Schema.Int.check(Schema.isGreaterThan(0)),
	subject: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
	fact: Schema.NonEmptyString.check(Schema.isMaxLength(1_024)),
	source: Schema.optionalKey(Schema.String),
});

const DreamAnalystOutputSchema = Schema.Struct({
	summary: Schema.String.check(Schema.isMaxLength(4_000)),
	memories: Schema.Array(RawMemoryFindingSchema).check(Schema.isMaxLength(64)),
	learned: Schema.Array(RawLearnedItemSchema).check(Schema.isMaxLength(64)),
});

interface VerifiedDreamMemoryFinding {
	readonly category: "profile" | "preference" | "decision" | "knowledge" | "lesson";
	readonly subject: string;
	readonly text: string;
	readonly citedSeqs: readonly number[];
	readonly confidence: number;
}

interface VerifiedDreamLearnedItem {
	readonly seq: number;
	readonly subject: string;
	readonly fact: string;
	readonly source: "user" | "outcome";
}

export interface VerifiedDreamThreadFindings {
	readonly scope: string;
	readonly threadId: string;
	readonly minSeq: number;
	readonly maxSeq: number;
	readonly summary: string;
	readonly memories: readonly VerifiedDreamMemoryFinding[];
	readonly learned: readonly VerifiedDreamLearnedItem[];
	readonly droppedUncitedCount: number;
}

export type DreamAnalystRunner = (
	request: DreamAnalystRequest,
) => Effect.Effect<unknown, { readonly message: string } | Error>;

const utf8Encoder = new TextEncoder();
const defaultDreamRedactor: Pick<RedactorService, "diagnostic"> = createRedactor();
const defaultRedactText = (s: string): string => diagnosticText(s, defaultDreamRedactor);

function clipText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}…[clipped]`;
}

function clipOutputHeadTail(text: string): string {
	if (text.length <= DREAM_OUTPUT_HEAD_CHARS + DREAM_OUTPUT_TAIL_CHARS + 32) return text;
	return `${text.slice(0, DREAM_OUTPUT_HEAD_CHARS)}\n…[omitted]…\n${text.slice(-DREAM_OUTPUT_TAIL_CHARS)}`;
}

function redactJsonStringValues(value: unknown, redactText: (s: string) => string): unknown {
	if (typeof value === "string") return redactText(value);
	if (Array.isArray(value)) return value.map((item) => redactJsonStringValues(item, redactText));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = redactJsonStringValues(v, redactText);
		}
		return out;
	}
	return value;
}

function redactAndClipSliceEntry(
	entry: RawDreamSliceEntry,
	redactText: (s: string) => string = defaultRedactText,
): RedactedDreamSliceItem {
	// invariant(05-compaction-spec §4.2): redact full strings and JSON values strictly before clipping so secrets spanning clip boundaries never leak.
	const fullRedactedText = entry.text !== undefined ? redactText(entry.text) : "";
	const clippedText = clipText(fullRedactedText, DREAM_TEXT_CLIP_CHARS);

	let clippedArgs: string | undefined;
	if (entry.toolArguments !== undefined) {
		const redactedArgs = redactJsonStringValues(entry.toolArguments, redactText);
		const serialized =
			typeof redactedArgs === "string" ? redactedArgs : canonicalJson(redactedArgs);
		clippedArgs = clipText(redactText(serialized), DREAM_ARGUMENT_CLIP_CHARS);
	}

	let clippedOutput: string | undefined;
	if (entry.toolOutput !== undefined) {
		const redactedOutput = redactText(entry.toolOutput);
		clippedOutput = clipOutputHeadTail(redactedOutput);
	}

	return {
		seq: entry.seq,
		kind: entry.kind,
		typed: entry.typed,
		createdMs: entry.createdMs,
		text: clippedText,
		...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
		...(clippedArgs !== undefined ? { toolArguments: clippedArgs } : {}),
		...(clippedOutput !== undefined ? { toolOutput: clippedOutput } : {}),
	};
}

export function buildDreamThreadSlice(
	scope: string,
	threadId: string,
	entries: readonly RawDreamSliceEntry[],
	options?: {
		readonly maxBytes?: number;
		readonly maxItems?: number;
		readonly redactText?: (s: string) => string;
	},
): DreamThreadSlice | undefined {
	const maxBytes = options?.maxBytes ?? DREAM_SLICE_MAX_BYTES;
	const maxItems = options?.maxItems ?? DREAM_SLICE_MAX_ITEMS;
	const redact = options?.redactText ?? defaultRedactText;

	const items: RedactedDreamSliceItem[] = [];
	const validSeqs = new Set<number>();
	const typedBySeq = new Map<number, boolean>();
	const lines: string[] = [];
	let totalBytes = 0;

	for (const raw of entries) {
		if (items.length >= maxItems) break;
		const item = redactAndClipSliceEntry(raw, redact);
		const parts = [`[seq=${item.seq} kind=${item.kind} typed=${item.typed ? "1" : "0"}]`];
		if (item.toolName) parts.push(`tool=${item.toolName}`);
		if (item.text.length > 0) parts.push(item.text);
		if (item.toolArguments) parts.push(`args=${item.toolArguments}`);
		if (item.toolOutput) parts.push(`out=${item.toolOutput}`);
		const line = parts.join(" ");
		const lineBytes = utf8Encoder.encode(line).byteLength + 1;
		if (items.length > 0 && totalBytes + lineBytes > maxBytes) break;
		items.push(item);
		validSeqs.add(item.seq);
		typedBySeq.set(item.seq, item.typed);
		lines.push(line);
		totalBytes += lineBytes;
	}

	if (items.length === 0) return undefined;
	return {
		scope,
		threadId,
		minSeq: items[0]?.seq ?? 0,
		maxSeq: items[items.length - 1]?.seq ?? 0,
		items,
		validSeqs,
		typedBySeq,
		totalBytes,
		sliceText: lines.join("\n"),
	};
}

function verifyAnalystCitations(
	slice: DreamThreadSlice,
	rawOutput: unknown,
	redactText: (s: string) => string = defaultRedactText,
): VerifiedDreamThreadFindings {
	const decoded = Schema.decodeUnknownOption(DreamAnalystOutputSchema)(rawOutput);
	if (Option.isNone(decoded)) {
		return {
			scope: slice.scope,
			threadId: slice.threadId,
			minSeq: slice.minSeq,
			maxSeq: slice.maxSeq,
			summary: "",
			memories: [],
			learned: [],
			droppedUncitedCount: 0,
		};
	}

	const output = decoded.value;
	const verifiedMemories: VerifiedDreamMemoryFinding[] = [];
	const verifiedLearned: VerifiedDreamLearnedItem[] = [];
	let droppedUncitedCount = 0;

	for (const item of output.memories) {
		const validCitations = item.citedSeqs.filter((seq) => slice.validSeqs.has(seq));
		if (validCitations.length !== item.citedSeqs.length || validCitations.length === 0) {
			droppedUncitedCount += 1;
			continue;
		}
		if (credentialRanges(item.subject).length > 0 || credentialRanges(item.text).length > 0) {
			droppedUncitedCount += 1;
			continue;
		}
		verifiedMemories.push({
			category: item.category,
			subject: redactText(item.subject).trim(),
			text: redactText(item.text).trim(),
			citedSeqs: [...new Set(validCitations)].sort((a, b) => a - b),
			confidence:
				typeof item.confidence === "number" && Number.isFinite(item.confidence)
					? Math.max(0, Math.min(1, item.confidence))
					: 0.8,
		});
	}

	for (const item of output.learned) {
		if (!slice.validSeqs.has(item.seq)) {
			droppedUncitedCount += 1;
			continue;
		}
		if (credentialRanges(item.subject).length > 0 || credentialRanges(item.fact).length > 0) {
			droppedUncitedCount += 1;
			continue;
		}
		// invariant(05-compaction-spec §4.2): compute learned.source strictly from stored DB typed[seq], ignoring any LLM-supplied source tag.
		const source = slice.typedBySeq.get(item.seq) === true ? "user" : "outcome";
		verifiedLearned.push({
			seq: item.seq,
			subject: redactText(item.subject).trim(),
			fact: redactText(item.fact).trim(),
			source,
		});
	}

	return {
		scope: slice.scope,
		threadId: slice.threadId,
		minSeq: slice.minSeq,
		maxSeq: slice.maxSeq,
		summary: redactText(output.summary).trim(),
		memories: verifiedMemories,
		learned: verifiedLearned,
		droppedUncitedCount,
	};
}

export function runParallelToollessAnalysts(input: {
	readonly slices: readonly DreamThreadSlice[];
	readonly forgetGeneration: number;
	readonly runAnalyst: DreamAnalystRunner;
	readonly isStillReadable: (threadId: string) => Effect.Effect<boolean>;
	readonly isEnabled: () => Effect.Effect<boolean>;
	readonly currentForgetGeneration: () => Effect.Effect<number>;
	readonly concurrency?: number;
	readonly timeoutMs?: number;
	readonly redactText?: (s: string) => string;
}): Effect.Effect<{
	readonly findings: readonly VerifiedDreamThreadFindings[];
	readonly abortedByForgetFence: boolean;
	readonly abortedByDisable: boolean;
	readonly failedThreads: readonly string[];
	readonly droppedUncitedCount: number;
}> {
	return Effect.gen(function* () {
		const concurrency = Math.max(1, input.concurrency ?? DREAM_ANALYST_CONCURRENCY);
		const timeoutMs = Math.max(100, input.timeoutMs ?? DREAM_ANALYSIS_TIMEOUT_MS);
		const redact = input.redactText ?? defaultRedactText;
		const findings: VerifiedDreamThreadFindings[] = [];
		const failedThreads: string[] = [];
		let abortedByForgetFence = false;
		let abortedByDisable = false;
		let droppedUncitedCount = 0;

		yield* Effect.forEach(
			input.slices,
			(slice) =>
				Effect.gen(function* () {
					if (!(yield* input.isEnabled())) {
						abortedByDisable = true;
						return;
					}
					if ((yield* input.currentForgetGeneration()) !== input.forgetGeneration) {
						abortedByForgetFence = true;
						return;
					}
					if (!(yield* input.isStillReadable(slice.threadId))) {
						return;
					}

					const req: DreamAnalystRequest = {
						scope: slice.scope,
						threadId: slice.threadId,
						forgetGeneration: input.forgetGeneration,
						tools: [],
						sliceText: slice.sliceText,
						sliceBytes: slice.totalBytes,
						validSeqs: [...slice.validSeqs],
					};

					const exit = yield* Effect.exit(
						input.runAnalyst(req).pipe(Effect.timeout(Duration.millis(timeoutMs))),
					);

					if ((yield* input.currentForgetGeneration()) !== input.forgetGeneration) {
						abortedByForgetFence = true;
						return;
					}
					if (!(yield* input.isEnabled())) {
						abortedByDisable = true;
						return;
					}
					if (!(yield* input.isStillReadable(slice.threadId))) {
						return;
					}

					if (exit._tag === "Failure") {
						failedThreads.push(slice.threadId);
						return;
					}

					const verified = verifyAnalystCitations(slice, exit.value, redact);
					droppedUncitedCount += verified.droppedUncitedCount;
					findings.push(verified);
				}),
			{ concurrency, discard: true },
		);

		return {
			findings,
			abortedByForgetFence,
			abortedByDisable,
			failedThreads,
			droppedUncitedCount,
		};
	});
}

export function buildConsolidationPacket(findings: readonly VerifiedDreamThreadFindings[]): {
	readonly mode: "full" | "outline";
	readonly bytes: number;
	readonly payloadJson: string;
	readonly digest: string;
} {
	const fullPayload = canonicalJson({ mode: "full", findings });
	const fullBytes = utf8Encoder.encode(fullPayload).byteLength;
	if (fullBytes <= DREAM_FINDINGS_OUTLINE_BYTES) {
		return {
			mode: "full",
			bytes: fullBytes,
			payloadJson: fullPayload,
			digest: hexEncode(sha256(utf8Encoder.encode(fullPayload))),
		};
	}
	const outline = findings.map((f) => ({
		threadId: f.threadId,
		minSeq: f.minSeq,
		maxSeq: f.maxSeq,
		summary: f.summary.slice(0, 400),
		memoryCount: f.memories.length,
		learnedCount: f.learned.length,
		subjects: [
			...new Set([...f.memories.map((m) => m.subject), ...f.learned.map((l) => l.subject)]),
		].slice(0, 16),
	}));
	const outlinePayload = canonicalJson({ mode: "outline", threads: outline });
	return {
		mode: "outline",
		bytes: utf8Encoder.encode(outlinePayload).byteLength,
		payloadJson: outlinePayload,
		digest: hexEncode(sha256(utf8Encoder.encode(outlinePayload))),
	};
}

function computeDreamPhaseOffsetMs(hostId: string): number {
	const hash = sha256(utf8Encoder.encode(`hudson/dream-phase/v1:${hostId}`));
	const n =
		((hash[0] ?? 0) << 24) | ((hash[1] ?? 0) << 16) | ((hash[2] ?? 0) << 8) | (hash[3] ?? 0);
	return Math.abs(n) % 3_600_000;
}

const DREAM_HOURS = [6, 18] as const;

function nextDreamDueMs(nowMs: number, hostId: string, timezoneOffsetMinutes = 0): number {
	const phaseMs = computeDreamPhaseOffsetMs(hostId);
	const offsetMs = timezoneOffsetMinutes * 60_000;
	const localNow = nowMs + offsetMs;
	const localDate = new Date(localNow);
	const year = localDate.getUTCFullYear();
	const month = localDate.getUTCMonth();
	const day = localDate.getUTCDate();

	for (const dayDelta of [0, 1]) {
		for (const hour of DREAM_HOURS) {
			const slotLocalMs = Date.UTC(year, month, day + dayDelta, hour, 0, 0, 0);
			const slotUtcMs = slotLocalMs - offsetMs + phaseMs;
			if (slotUtcMs > nowMs) return slotUtcMs;
		}
	}
	return nowMs + 12 * 3_600_000;
}

export function isDreamSlotDue(
	nowMs: number,
	hostId: string,
	lastRunSlotMs: number | null,
	timezoneOffsetMinutes = 0,
): { readonly due: boolean; readonly slotMs: number; readonly nextDueMs: number } {
	const phaseMs = computeDreamPhaseOffsetMs(hostId);
	const offsetMs = timezoneOffsetMinutes * 60_000;
	const localNow = nowMs + offsetMs;
	const localDate = new Date(localNow);
	const year = localDate.getUTCFullYear();
	const month = localDate.getUTCMonth();
	const day = localDate.getUTCDate();

	let latestPastSlot: number | null = null;
	for (const dayDelta of [-1, 0]) {
		for (const hour of DREAM_HOURS) {
			const slotUtcMs = Date.UTC(year, month, day + dayDelta, hour, 0, 0, 0) - offsetMs + phaseMs;
			if (slotUtcMs <= nowMs) {
				if (latestPastSlot === null || slotUtcMs > latestPastSlot) {
					latestPastSlot = slotUtcMs;
				}
			}
		}
	}
	const nextDue = nextDreamDueMs(nowMs, hostId, timezoneOffsetMinutes);
	if (latestPastSlot !== null && (lastRunSlotMs === null || latestPastSlot > lastRunSlotMs)) {
		return { due: true, slotMs: latestPastSlot, nextDueMs: nextDue };
	}
	return { due: false, slotMs: latestPastSlot ?? nowMs, nextDueMs: nextDue };
}

export const DREAM_MAX_THREADS_PER_PASS = 12;
export const DREAM_INSPECT_BATCH_SIZE = 50;

const DREAM_COORDINATOR_DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS dream_cursors (
  scope TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  baseline INTEGER NOT NULL DEFAULT 0,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  last_dream_ms INTEGER NOT NULL DEFAULT 0,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, thread_id)
) STRICT`,
	`CREATE TABLE IF NOT EXISTS dream_schedule_state (
  scope TEXT PRIMARY KEY,
  baseline_set INTEGER NOT NULL DEFAULT 0,
  last_run_slot_ms INTEGER,
  next_due_ms INTEGER NOT NULL,
  forget_generation INTEGER NOT NULL DEFAULT 0,
  updated_ms INTEGER NOT NULL
) STRICT`,
];

function ensureDreamCoordinatorSchemaSync(tx: SqliteSyncTx): void {
	for (const ddl of DREAM_COORDINATOR_DDL) {
		tx.exec(ddl);
	}
}

export interface DreamCandidateThread {
	readonly threadId: string;
	readonly latestSeq: number;
	readonly runningMinSeq: number | null;
	readonly typedCount: number;
	readonly waitedMs: number;
}

export interface DreamCursorRow {
	readonly scope: string;
	readonly thread_id: string;
	readonly last_seq: number;
	readonly baseline: number;
	readonly failed_attempts: number;
	readonly last_dream_ms: number;
	readonly updated_ms: number;
}

export interface DreamScheduleStateRow {
	readonly baseline_set: number;
	readonly last_run_slot_ms: number | null;
	readonly next_due_ms: number;
	readonly forget_generation: number;
}

function compareDreamCandidatePriority(
	a: {
		readonly waitedMs: number;
		readonly failedAttempts: number;
		readonly typedCount: number;
		readonly latestSeq: number;
		readonly threadId: string;
	},
	b: {
		readonly waitedMs: number;
		readonly failedAttempts: number;
		readonly typedCount: number;
		readonly latestSeq: number;
		readonly threadId: string;
	},
): number {
	if (a.waitedMs !== b.waitedMs) return b.waitedMs - a.waitedMs;
	if (a.failedAttempts !== b.failedAttempts) return a.failedAttempts - b.failedAttempts;
	if (a.typedCount !== b.typedCount) return b.typedCount - a.typedCount;
	if (a.latestSeq !== b.latestSeq) return b.latestSeq - a.latestSeq;
	return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
}

export function readDreamScheduleStateEffect(
	connection: SqliteConnection | undefined,
	scope: string,
): Effect.Effect<DreamScheduleStateRow | undefined> {
	if (!connection) return Effect.succeed(undefined);
	return connection
		.readQueryOnly((tx) => {
			if (
				!tx.get(
					"SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='dream_schedule_state'",
				)
			) {
				return undefined;
			}
			return tx.get<DreamScheduleStateRow>(
				"SELECT baseline_set, last_run_slot_ms, next_due_ms, forget_generation FROM dream_schedule_state WHERE scope = ?",
				scope,
			);
		})
		.pipe(Effect.orElseSucceed(() => undefined));
}

export function loadDreamCursorsMapEffect(
	connection: SqliteConnection | undefined,
	scope: string,
): Effect.Effect<ReadonlyMap<string, DreamCursorRow>> {
	if (!connection) return Effect.succeed(new Map());
	return connection
		.readQueryOnly((tx) => {
			if (!tx.get("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='dream_cursors'")) {
				return [] as DreamCursorRow[];
			}
			return tx.all<DreamCursorRow>("SELECT * FROM dream_cursors WHERE scope = ?", scope);
		})
		.pipe(
			Effect.orElseSucceed(() => [] as DreamCursorRow[]),
			Effect.map((rows) => new Map(rows.map((r) => [r.thread_id, r]))),
		);
}

export function commitDreamBaselineEffect(
	connection: SqliteConnection | undefined,
	params: {
		readonly scope: string;
		readonly candidates: readonly DreamCandidateThread[];
		readonly slotMs: number;
		readonly nextDueMs: number;
		readonly forgetGeneration: number;
		readonly nowMs: number;
	},
): Effect.Effect<readonly { readonly threadId: string; readonly lastSeq: number }[]> {
	const cursorUpdates = params.candidates.map((cand) => ({
		threadId: cand.threadId,
		lastSeq:
			cand.runningMinSeq !== null
				? Math.min(cand.latestSeq, Math.max(0, cand.runningMinSeq - 1))
				: cand.latestSeq,
	}));
	if (!connection) return Effect.succeed(cursorUpdates);
	return connection
		.writeImmediate((tx) => {
			ensureDreamCoordinatorSchemaSync(tx);
			for (const upd of cursorUpdates) {
				tx.run(
					`INSERT INTO dream_cursors(scope, thread_id, last_seq, baseline, failed_attempts, last_dream_ms, updated_ms)
					 VALUES(?, ?, ?, 1, 0, ?, ?)
					 ON CONFLICT(scope, thread_id) DO NOTHING`,
					params.scope,
					upd.threadId,
					upd.lastSeq,
					params.nowMs,
					params.nowMs,
				);
			}
			tx.run(
				`INSERT INTO dream_schedule_state(scope, baseline_set, last_run_slot_ms, next_due_ms, forget_generation, updated_ms)
				 VALUES(?, 1, ?, ?, ?, ?)
				 ON CONFLICT(scope) DO UPDATE SET
				   baseline_set = 1,
				   last_run_slot_ms = excluded.last_run_slot_ms,
				   next_due_ms = excluded.next_due_ms,
				   updated_ms = excluded.updated_ms`,
				params.scope,
				params.slotMs,
				params.nextDueMs,
				params.forgetGeneration,
				params.nowMs,
			);
			return cursorUpdates;
		})
		.pipe(Effect.orElseSucceed(() => cursorUpdates));
}

export function commitDreamTickResultEffect(
	connection: SqliteConnection | undefined,
	params: {
		readonly scope: string;
		readonly startGen: number;
		readonly cursorUpdates: readonly { readonly threadId: string; readonly lastSeq: number }[];
		readonly failedThreads: readonly string[];
		readonly slotMs: number;
		readonly nextDueMs: number;
		readonly nowMs: number;
	},
): Effect.Effect<boolean> {
	if (!connection) return Effect.succeed(false);
	return connection
		.writeImmediate((tx) => {
			ensureDreamCoordinatorSchemaSync(tx);
			const dbGen =
				tx.get<{ readonly forget_generation: number }>(
					"SELECT forget_generation FROM dream_schedule_state WHERE scope = ?",
					params.scope,
				)?.forget_generation ?? 0;
			if (dbGen > params.startGen) return true;
			for (const upd of params.cursorUpdates) {
				tx.run(
					`INSERT INTO dream_cursors(scope, thread_id, last_seq, baseline, failed_attempts, last_dream_ms, updated_ms)
					 VALUES(?, ?, ?, 0, 0, ?, ?)
					 ON CONFLICT(scope, thread_id) DO UPDATE SET
					   last_seq = MAX(dream_cursors.last_seq, excluded.last_seq),
					   failed_attempts = 0,
					   last_dream_ms = excluded.last_dream_ms,
					   updated_ms = excluded.updated_ms`,
					params.scope,
					upd.threadId,
					upd.lastSeq,
					params.nowMs,
					params.nowMs,
				);
			}
			for (const failedTid of params.failedThreads) {
				tx.run(
					`INSERT INTO dream_cursors(scope, thread_id, last_seq, baseline, failed_attempts, last_dream_ms, updated_ms)
					 VALUES(?, ?, 0, 0, 1, 0, ?)
					 ON CONFLICT(scope, thread_id) DO UPDATE SET
					   failed_attempts = dream_cursors.failed_attempts + 1,
					   updated_ms = excluded.updated_ms`,
					params.scope,
					failedTid,
					params.nowMs,
				);
			}
			tx.run(
				`INSERT INTO dream_schedule_state(scope, baseline_set, last_run_slot_ms, next_due_ms, forget_generation, updated_ms)
				 VALUES(?, 1, ?, ?, ?, ?)
				 ON CONFLICT(scope) DO UPDATE SET
				   baseline_set = 1,
				   last_run_slot_ms = excluded.last_run_slot_ms,
				   next_due_ms = excluded.next_due_ms,
				   updated_ms = excluded.updated_ms`,
				params.scope,
				params.slotMs,
				params.nextDueMs,
				params.startGen,
				params.nowMs,
			);
			return false;
		})
		.pipe(Effect.orElseSucceed(() => false));
}

export function bumpForgetGenerationDbEffect(
	connection: SqliteConnection | undefined,
	scope: string | undefined,
	nextGen: number,
	nowMs: number,
): Effect.Effect<number> {
	if (!connection || !scope) return Effect.succeed(nextGen);
	return connection
		.writeImmediate((tx) => {
			ensureDreamCoordinatorSchemaSync(tx);
			tx.run(
				`INSERT INTO dream_schedule_state(scope, baseline_set, last_run_slot_ms, next_due_ms, forget_generation, updated_ms)
				 VALUES(?, 0, NULL, ?, ?, ?)
				 ON CONFLICT(scope) DO UPDATE SET
				   forget_generation = MAX(dream_schedule_state.forget_generation + 1, excluded.forget_generation),
				   updated_ms = excluded.updated_ms`,
				scope,
				nowMs,
				nextGen,
				nowMs,
			);
			return (
				tx.get<{ readonly forget_generation: number }>(
					"SELECT forget_generation FROM dream_schedule_state WHERE scope = ?",
					scope,
				)?.forget_generation ?? nextGen
			);
		})
		.pipe(Effect.orElseSucceed(() => nextGen));
}

export function selectPrioritizedDreamCandidates(
	allCandidates: readonly DreamCandidateThread[],
	cursorMap: ReadonlyMap<string, DreamCursorRow>,
	maxThreads: number,
) {
	return allCandidates
		.map((cand) => {
			const cursor = cursorMap.get(cand.threadId);
			const upperSeq =
				cand.runningMinSeq !== null
					? Math.min(cand.latestSeq, Math.max(0, cand.runningMinSeq - 1))
					: cand.latestSeq;
			return {
				cand,
				lastSeq: cursor?.last_seq ?? 0,
				upperSeq,
				failedAttempts: cursor?.failed_attempts ?? 0,
				waitedMs: cand.waitedMs,
				typedCount: cand.typedCount,
				latestSeq: cand.latestSeq,
				threadId: cand.threadId,
			};
		})
		.filter((item) => item.upperSeq > item.lastSeq)
		.sort(compareDreamCandidatePriority)
		.slice(0, Math.max(1, maxThreads));
}
