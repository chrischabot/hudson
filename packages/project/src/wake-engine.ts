import {
	deriveBatchId,
	deriveGroupId,
	type EventTargetId,
	type WakeBatchClass,
} from "@hudson/events/ids";
import {
	DEFAULT_FULL_BATCH_ITEMS,
	decideWake,
	escapeWakeField,
	estimatedWakeTokens,
} from "@hudson/events/wake";
import { nextWakeBoundary } from "@hudson/events/wake-hours";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { EventGroupId } from "@hudson/protocol/ids";
import type { StoreError } from "@hudson/store/errors";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { calendarWindows, effectiveWakePolicy } from "./event-rules.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	assertProjectHomeWritableSync,
	type ProjectStorageError,
	runSyncSavepointOutcome,
} from "./storage.ts";
import { groupNotice } from "./wake-voices.ts";

const STORM_OPENING_LIMIT_PER_MIN = 50;
const STORM_WINDOW_MS = 60_000;
const STORM_MIN_DURATION_MS = 15 * 60_000;
const MAX_ACTIVE_NON_OVERFLOW_GROUPS = 5_000;
export const MAX_WAKE_BATCH_ITEMS = DEFAULT_FULL_BATCH_ITEMS;
const GROUP_INACTIVE_RESOLVE_MS = 24 * 60 * 60_000;

export type EventUrgency = "immediate" | "expedite" | "routine" | "digest";
type EventGroupState = "open" | "muted" | "resolved" | "snoozed";

export interface PlacedEventInput {
	readonly eventId: string;
	readonly targetId: EventTargetId;
	readonly sourceId: string;
	readonly externalId: string;
	readonly fingerprint: string;
	readonly severity: 1 | 2 | 3 | 4 | 5;
	readonly urgency?: EventUrgency;
	readonly muted?: boolean;
	readonly verifiedEmergency?: boolean;
	readonly subject: string;
	readonly excerpt: string;
	readonly payload: unknown;
	readonly receivedAt: number;
}

interface IngestEventOutcome {
	readonly eventId: string;
	readonly deduplicated: boolean;
	readonly seq: number;
	readonly groupId: string;
	readonly stormActive: boolean;
	readonly overflowed: boolean;
}

interface StoredIngestedEvent {
	readonly eventId: string;
	readonly seq: number;
	readonly targetId: string;
	readonly sourceId: string;
	readonly externalId: string;
	readonly groupId: string;
	readonly severity: number;
	readonly urgency: EventUrgency;
	readonly subject: string;
	readonly excerpt: string;
	readonly payloadJson: string;
	readonly receivedAt: number;
}

interface ClaimedWakeBatch {
	readonly batchId: string;
	readonly targetId: string;
	readonly wakeClass: WakeBatchClass;
	readonly minSeq: number;
	readonly maxSeq: number;
	readonly itemCount: number;
	readonly eventCount: number;
	readonly renderText: string;
	readonly renderHash: string;
	readonly estimatedTokens: number;
}

interface WakeAccumulationSnapshot {
	readonly openBatches: number;
	readonly heldRows: number;
	readonly pendingLedgerRows: number;
}

function urgencyFromSeverity(severity: 1 | 2 | 3 | 4 | 5): EventUrgency {
	if (severity === 5) return "immediate";
	if (severity === 4) return "expedite";
	if (severity >= 2) return "routine";
	return "digest";
}

function urgencyRank(urgency: EventUrgency): number {
	switch (urgency) {
		case "immediate":
			return 4;
		case "expedite":
			return 3;
		case "routine":
			return 2;
		case "digest":
			return 1;
	}
}

interface TrackedGroup {
	readonly groupId: string;
	readonly lastActivityAt: number;
	readonly generation: number;
	readonly state: EventGroupState;
}

function countOpeningsInWindow(
	timestampsBySource: Map<string, number[]>,
	sourceId: string,
	nowMs: number,
): number {
	const arr = timestampsBySource.get(sourceId);
	if (!arr || arr.length === 0) return 0;
	const cutoff = nowMs - STORM_WINDOW_MS;
	let firstValid = 0;
	for (const ts of arr) {
		if (ts >= cutoff) break;
		firstValid += 1;
	}
	if (firstValid > 0) {
		arr.splice(0, firstValid);
	}
	let count = 0;
	for (const ts of arr) {
		if (ts >= cutoff && ts <= nowMs) count += 1;
	}
	return count;
}

function recordOpeningTimestamp(
	timestampsBySource: Map<string, number[]>,
	sourceId: string,
	nowMs: number,
): void {
	const arr = timestampsBySource.get(sourceId) ?? [];
	arr.push(nowMs);
	timestampsBySource.set(sourceId, arr);
}

function ingestOneSync(
	tx: SqliteSyncTx,
	input: PlacedEventInput,
	state: {
		nextSeq: number;
		activeNonOverflowCount: number;
		readonly sourceOpeningTimestamps: Map<string, number[]>;
		readonly sourceStormUntil: Map<string, number>;
		readonly existingGroups: Map<string, TrackedGroup>;
	},
): IngestEventOutcome {
	const dup = tx.get<{
		readonly event_id: string;
		readonly seq: number;
		readonly group_id: string;
	}>(
		"SELECT event_id, seq, group_id FROM ingested_events WHERE (source_id = ? AND external_id = ?) OR event_id = ? LIMIT 1",
		input.sourceId,
		input.externalId,
		input.eventId,
	);
	if (dup) {
		return {
			eventId: dup.event_id,
			deduplicated: true,
			seq: dup.seq,
			groupId: dup.group_id,
			stormActive: (state.sourceStormUntil.get(input.sourceId) ?? 0) > input.receivedAt,
			overflowed: false,
		};
	}

	const urgency = input.urgency ?? urgencyFromSeverity(input.severity);
	const lookupKey = `${input.targetId}\x1f${input.sourceId}\x1f${input.fingerprint}`;
	const existing = state.existingGroups.get(lookupKey);

	let stormUntil = state.sourceStormUntil.get(input.sourceId) ?? 0;
	let stormActive = stormUntil > input.receivedAt;
	let overflowed = false;
	let effectiveFingerprint = input.fingerprint;
	let generation = 0;
	let isMutedGroup = false;
	let isNewOpening = false;

	if (existing) {
		if (existing.state === "muted") {
			generation = existing.generation;
			isMutedGroup = true;
		} else if (existing.state === "resolved") {
			// invariant(AD-31/Groups): a new event arriving for a resolved group starts a new generation rather than resurrecting the resolved row.
			generation = existing.generation + 1;
			isNewOpening = true;
		} else if (input.receivedAt - existing.lastActivityAt >= GROUP_INACTIVE_RESOLVE_MS) {
			tx.run(
				"UPDATE event_groups SET state='resolved' WHERE group_id=? AND NOT EXISTS(SELECT 1 FROM wake_items w JOIN ingested_events e USING(seq) WHERE e.group_id=event_groups.group_id AND w.state='held')",
				existing.groupId,
			);
			generation = existing.generation + 1;
			isNewOpening = true;
		} else {
			generation = existing.generation;
		}
	} else {
		isNewOpening = true;
	}

	if (isNewOpening) {
		const openingsInWindow = countOpeningsInWindow(
			state.sourceOpeningTimestamps,
			input.sourceId,
			input.receivedAt,
		);
		if (!stormActive && openingsInWindow >= STORM_OPENING_LIMIT_PER_MIN) {
			stormActive = true;
			stormUntil = input.receivedAt + STORM_MIN_DURATION_MS;
			state.sourceStormUntil.set(input.sourceId, stormUntil);
			tx.run(
				`INSERT INTO event_sources(source_id, provider, hub_hook_id, storm_until, version, created_at)
				 VALUES(?, 'placed', NULL, ?, 1, ?)
				 ON CONFLICT(source_id) DO UPDATE SET storm_until = MAX(storm_until, excluded.storm_until)`,
				input.sourceId,
				stormUntil,
				input.receivedAt,
			);
		}
		if (stormActive && !input.verifiedEmergency) {
			effectiveFingerprint = `storm:${input.sourceId}`;
			overflowed = true;
			const existingStorm = state.existingGroups.get(
				`${input.targetId}\x1f${input.sourceId}\x1f${effectiveFingerprint}`,
			);
			if (existingStorm) {
				if (existingStorm.state === "muted") {
					generation = existingStorm.generation;
					isMutedGroup = true;
				} else if (existingStorm.state === "resolved") {
					generation = existingStorm.generation + 1;
				} else {
					generation = existingStorm.generation;
				}
			} else {
				generation = 0;
			}
		} else if (
			!input.verifiedEmergency &&
			state.activeNonOverflowCount >= MAX_ACTIVE_NON_OVERFLOW_GROUPS
		) {
			effectiveFingerprint = `overflow:${input.sourceId}`;
			overflowed = true;
			const existingOverflow = state.existingGroups.get(
				`${input.targetId}\x1f${input.sourceId}\x1f${effectiveFingerprint}`,
			);
			if (existingOverflow) {
				if (existingOverflow.state === "muted") {
					generation = existingOverflow.generation;
					isMutedGroup = true;
				} else if (existingOverflow.state === "resolved") {
					generation = existingOverflow.generation + 1;
				} else {
					generation = existingOverflow.generation;
				}
			} else {
				generation = 0;
			}
		} else {
			recordOpeningTimestamp(state.sourceOpeningTimestamps, input.sourceId, input.receivedAt);
			state.activeNonOverflowCount += 1;
		}
	}

	const current = state.existingGroups.get(
		`${input.targetId}\x1f${input.sourceId}\x1f${effectiveFingerprint}`,
	);
	const groupId =
		current?.generation === generation
			? current.groupId
			: deriveGroupId(
					input.targetId,
					canonicalJson([input.sourceId, effectiveFingerprint]),
					generation,
				);
	const seq = state.nextSeq;
	state.nextSeq += 1;

	const initialState: EventGroupState = isMutedGroup ? "muted" : "open";
	const silenced = isMutedGroup || input.muted === true;
	const initialUnseen = silenced ? 0 : 1;

	// invariant(AD-31/Groups): upsert never overwrites a muted group back to open and never increments unseen_count on muted groups.
	tx.run(
		`INSERT INTO event_groups(
			group_id, target_id, source_id, fingerprint, generation, state,
			severity, urgency, overflow, event_count, unseen_count,
			latest_event_id, latest_seq, last_activity_at, created_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
		ON CONFLICT(group_id) DO UPDATE SET
			severity = MAX(severity, excluded.severity),
			urgency = CASE
				WHEN excluded.severity >= severity THEN excluded.urgency
				ELSE urgency
			END,
			event_count = event_count + 1,
			unseen_count = CASE
				WHEN event_groups.state = 'muted' THEN event_groups.unseen_count
				ELSE event_groups.unseen_count + excluded.unseen_count
			END,
			latest_event_id = excluded.latest_event_id,
			latest_seq = excluded.latest_seq,
			last_activity_at = MAX(last_activity_at, excluded.last_activity_at),
			state = CASE
				WHEN event_groups.state IN ('muted', 'snoozed') THEN event_groups.state
				ELSE 'open'
			END`,
		groupId,
		input.targetId,
		input.sourceId,
		effectiveFingerprint,
		generation,
		initialState,
		input.severity,
		urgency,
		overflowed ? 1 : 0,
		initialUnseen,
		input.eventId,
		seq,
		input.receivedAt,
		input.receivedAt,
	);

	state.existingGroups.set(`${input.targetId}\x1f${input.sourceId}\x1f${effectiveFingerprint}`, {
		groupId,
		lastActivityAt: input.receivedAt,
		generation,
		state: initialState,
	});

	tx.run(
		`INSERT INTO ingested_events(
			event_id, seq, target_id, source_id, external_id, group_id,
			severity, urgency, subject, excerpt, payload_json, received_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		input.eventId,
		seq,
		input.targetId,
		input.sourceId,
		input.externalId,
		groupId,
		input.severity,
		urgency,
		input.subject.slice(0, 240),
		input.excerpt.slice(0, 1200),
		canonicalJson(input.payload),
		input.receivedAt,
	);

	if (!silenced) {
		tx.run(
			`INSERT OR IGNORE INTO wake_items(
				seq, target_id, kind, urgency, state, batch_id, payload_json, created_at
			) VALUES(?, ?, ?, ?, 'held', NULL, ?, ?)`,
			seq,
			input.targetId,
			input.verifiedEmergency ? "emergency" : "event",
			urgency,
			canonicalJson({ eventId: input.eventId, groupId, sourceId: input.sourceId }),
			input.receivedAt,
		);
	}

	return {
		eventId: input.eventId,
		deduplicated: false,
		seq,
		groupId,
		stormActive,
		overflowed,
	};
}

export function ingestPlacedEventsSync(
	tx: SqliteSyncTx,
	events: readonly PlacedEventInput[],
): readonly IngestEventOutcome[] {
	const firstEvent = events[0];
	if (!firstEvent) return [];
	assertProjectHomeWritableSync(tx);
	const seqRow = tx.get<{ readonly max_seq: number | null }>(
		"SELECT MAX(seq) AS max_seq FROM ingested_events",
	);
	const activeCountRow = tx.get<{ readonly cnt: number }>(
		"SELECT COUNT(*) AS cnt FROM event_groups WHERE state = 'open' AND overflow = 0",
	);
	let minTs = firstEvent.receivedAt;
	for (const ev of events) {
		if (ev.receivedAt < minTs) minTs = ev.receivedAt;
	}
	const windowStart = minTs - STORM_WINDOW_MS;
	const recentOpeningRows = tx.all<{ readonly source_id: string; readonly created_at: number }>(
		"SELECT source_id, created_at FROM event_groups WHERE overflow = 0 AND created_at >= ? ORDER BY created_at ASC",
		windowStart,
	);
	const sourceOpeningTimestamps = new Map<string, number[]>();
	for (const r of recentOpeningRows) {
		const arr = sourceOpeningTimestamps.get(r.source_id) ?? [];
		arr.push(r.created_at);
		sourceOpeningTimestamps.set(r.source_id, arr);
	}
	const sourceRows = tx.all<{ readonly source_id: string; readonly storm_until: number }>(
		"SELECT source_id, storm_until FROM event_sources",
	);
	const groupRows = tx.all<{
		readonly group_id: string;
		readonly target_id: string;
		readonly source_id: string;
		readonly fingerprint: string;
		readonly generation: number;
		readonly state: EventGroupState;
		readonly last_activity_at: number;
	}>(
		"SELECT group_id, target_id, source_id,fingerprint, generation, state, last_activity_at FROM event_groups ORDER BY generation ASC",
	);
	const existingGroups = new Map<string, TrackedGroup>();
	for (const r of groupRows) {
		existingGroups.set(`${r.target_id}\x1f${r.source_id}\x1f${r.fingerprint}`, {
			groupId: r.group_id,
			lastActivityAt: r.last_activity_at,
			generation: r.generation,
			state: r.state,
		});
	}

	const state = {
		nextSeq: (seqRow?.max_seq ?? 0) + 1,
		activeNonOverflowCount: activeCountRow?.cnt ?? 0,
		sourceOpeningTimestamps,
		sourceStormUntil: new Map(sourceRows.map((r) => [r.source_id, r.storm_until])),
		existingGroups,
	};

	const outcomes: IngestEventOutcome[] = [];
	for (const ev of events) {
		outcomes.push(ingestOneSync(tx, ev, state));
	}
	return outcomes;
}
export function ingestPlacedEvents(
	conn: SqliteConnection,
	events: readonly PlacedEventInput[],
): Effect.Effect<readonly IngestEventOutcome[], ProjectStorageError | RefusalSignal> {
	if (events.length === 0) return Effect.succeed([]);
	return runSyncSavepointOutcome(conn, "wake_ingest_batch", (tx) => {
		return ingestPlacedEventsSync(tx, events);
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function setEventGroupState(
	conn: SqliteConnection,
	groupId: string,
	state: EventGroupState,
	nowMs: number,
): Effect.Effect<boolean, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "wake_group_state", (tx) => {
		assertProjectHomeWritableSync(tx);
		const res = tx.run(
			`UPDATE event_groups
			 SET state = ?,
				 unseen_count = CASE WHEN ? IN ('muted', 'resolved') THEN 0 ELSE unseen_count END,
				 last_activity_at = MAX(last_activity_at, ?)
			 WHERE group_id = ?`,
			state,
			state,
			nowMs,
			groupId,
		);
		if (res.changes > 0 && (state === "muted" || state === "resolved")) {
			tx.run(
				`UPDATE wake_items
				 SET state = ?
				 WHERE state = 'held'
					AND seq IN (SELECT seq FROM ingested_events WHERE group_id = ?)`,
				state,
				groupId,
			);
		}
		return res.changes > 0;
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function getIngestedEventById(
	conn: SqliteConnection,
	eventId: string,
): Effect.Effect<StoredIngestedEvent | undefined, StoreError> {
	return conn.readQueryOnly((tx) => {
		const row = tx.get<{
			readonly event_id: string;
			readonly seq: number;
			readonly target_id: string;
			readonly source_id: string;
			readonly external_id: string;
			readonly group_id: string;
			readonly severity: number;
			readonly urgency: EventUrgency;
			readonly subject: string;
			readonly excerpt: string;
			readonly payload_json: string;
			readonly received_at: number;
		}>("SELECT * FROM ingested_events WHERE event_id = ?", eventId);
		if (!row) return undefined;
		return {
			eventId: row.event_id,
			seq: row.seq,
			targetId: row.target_id,
			sourceId: row.source_id,
			externalId: row.external_id,
			groupId: row.group_id,
			severity: row.severity,
			urgency: row.urgency,
			subject: row.subject,
			excerpt: row.excerpt,
			payloadJson: row.payload_json,
			receivedAt: row.received_at,
		};
	});
}

interface WakeClaim {
	readonly targetId: EventTargetId;
	readonly wakeClass: WakeBatchClass;
	readonly nowMs: number;
	readonly timezone?: string;
	readonly maxItems?: number;
	readonly publish?: boolean;
}
export function claimWakeSync(tx: SqliteSyncTx, input: WakeClaim): ClaimedWakeBatch | null {
	const maxItems = Math.min(
		MAX_WAKE_BATCH_ITEMS,
		Math.max(1, input.maxItems ?? MAX_WAKE_BATCH_ITEMS),
	);
	assertProjectHomeWritableSync(tx);
	const account = input.targetId === "account";
	const status = tx.get<{ status: string }>(
		`SELECT status FROM ${account ? "account_meta" : "project_meta"} LIMIT 1`,
	)?.status;
	if (status && !["active", "live"].includes(status)) return null;
	const cfg = tx.get<{ idle_ms: number; question_ms: number }>(
		"SELECT * FROM executive_room_settings WHERE id=1",
	);
	if (!cfg) throw new Error("Missing executive_room_settings row");
	const calendar = nextWakeBoundary(input.nowMs, null, calendarWindows(tx, input.nowMs));
	const holdRow = tx.get<{ until: number }>(
		"SELECT max(coalesce((SELECT max(expires_ms) FROM executive_presence),0),coalesce((SELECT started_ms+? FROM executive_question_window WHERE id=1),0)) AS until",
		cfg.question_ms,
	);
	if (!holdRow) throw new Error("Room hold query returned no row");
	const hold = Math.max(
		holdRow.until,
		calendar.inside ? (calendar.nextWakeAtMs ?? Number.MAX_SAFE_INTEGER) : 0,
	);
	const cohortSql =
		"SELECT e.seq,e.group_id AS event_group,COALESCE(CASE WHEN json_array_length(s.body,'$.records')>0 THEN s.id ELSE s.audience END,'legacy') AS cohort FROM ingested_events e LEFT JOIN signal_occurrences s ON s.id=e.event_id WHERE s.id IS NULL OR s.tier=3";
	const pending = tx.get<{ cohort: string; emergency: number }>(
		`SELECT c.cohort,(w.kind='emergency') AS emergency FROM wake_items w JOIN (${cohortSql}) c USING(seq) JOIN ingested_events e USING(seq) JOIN event_groups g USING(group_id) WHERE w.target_id=? AND w.state='held' AND g.state='open' ORDER BY emergency DESC,e.received_at,w.seq LIMIT 1`,
		input.targetId,
	);
	const emergency =
		!!pending?.emergency ||
		!!tx.get(
			"SELECT 1 FROM wake_batches WHERE target_id=? AND wake_class='immediate' AND state NOT IN ('done','stopped') LIMIT 1",
			input.targetId,
		);
	const wakeClass = emergency ? "immediate" : "routine";
	if (!emergency && hold > input.nowMs) return null;
	const existingOpen = tx.get<{
		readonly batch_id: string;
		readonly target_id: string;
		readonly wake_class: WakeBatchClass;
		readonly min_seq: number;
		readonly max_seq: number;
		readonly item_count: number;
		readonly event_count: number;
		readonly render_text: string;
		readonly render_hash: string;
	}>(
		`SELECT batch_id, target_id, wake_class, min_seq, max_seq, item_count, event_count, render_text, render_hash
			 FROM wake_batches
			 WHERE target_id = ? AND wake_class = ? AND state NOT IN ('done', 'stopped')
			 ORDER BY created_at ASC
			 LIMIT 1`,
		input.targetId,
		wakeClass,
	);
	if (existingOpen) {
		return {
			batchId: existingOpen.batch_id,
			targetId: existingOpen.target_id,
			wakeClass: existingOpen.wake_class,
			minSeq: existingOpen.min_seq,
			maxSeq: existingOpen.max_seq,
			itemCount: existingOpen.item_count,
			eventCount: existingOpen.event_count,
			renderText: existingOpen.render_text,
			renderHash: existingOpen.render_hash,
			estimatedTokens: estimatedWakeTokens(
				new TextEncoder().encode(existingOpen.render_text).byteLength,
			),
		};
	}

	const emergencyOnly = Number(emergency);
	const cohort = pending?.cohort;
	if (!cohort) return null;
	const groups = tx.all<{
		group_id: EventGroupId;
		source_id: string;
		fingerprint: string;
		severity: number;
		urgency: EventUrgency;
		event_count: number;
		unseen_count: number;
		latest_event_id: string;
		earliest_seq: number;
		latest_seq: number;
		last_activity_at: number;
		first_at: number;
		subject: string;
	}>(
		`WITH pending AS (SELECT w.seq,e.*, row_number() OVER(PARTITION BY e.group_id ORDER BY w.seq DESC) AS newest FROM wake_items w JOIN ingested_events e USING(seq) JOIN (${cohortSql}) c USING(seq) WHERE c.cohort=? AND w.target_id=? AND w.state='held' AND (w.kind='emergency')=?) SELECT g.group_id,g.source_id,g.fingerprint,max(e.severity) AS severity,CASE WHEN ?=1 THEN 'immediate' ELSE CASE max(CASE e.urgency WHEN 'immediate' THEN 2 WHEN 'expedite' THEN 2 WHEN 'routine' THEN 1 ELSE 0 END) WHEN 2 THEN 'expedite' WHEN 1 THEN 'routine' ELSE 'digest' END END AS urgency,g.event_count,count(*) AS unseen_count,max(CASE WHEN e.newest=1 THEN e.event_id END) AS latest_event_id,min(e.seq) AS earliest_seq,max(e.seq) AS latest_seq,max(e.received_at) AS last_activity_at,min(e.received_at) AS first_at,max(CASE WHEN e.newest=1 THEN e.subject END) AS subject
 FROM pending e JOIN event_groups g ON g.group_id=e.group_id WHERE g.state='open' GROUP BY g.group_id`,
		cohort,
		input.targetId,
		emergencyOnly,
		emergencyOnly,
	);
	if (!groups.length) return null;
	const policy = effectiveWakePolicy(tx, account, input.timezone ?? "UTC");
	const selected = decideWake(
		{
			...policy,
			maxIntervalMs: cfg.idle_ms,
			...(input.publish ? {} : { coalesceWindowMs: 0, expediteMs: 0, digestMaxWaitMs: 0 }),
		},
		{
			groups: groups.map((g) => ({
				groupId: g.group_id,
				urgency: g.urgency,
				pendingSince: g.first_at,
				verifiedEmergency: emergency,
			})),
			items: [],
			routineBatch: null,
			immediateBatch: null,
			suspended: null,
			routineHoldUntil: hold,
			state: {
				currentIntervalMs: policy.baseIntervalMs,
				lastWakeAt: input.publish
					? (tx.get<{ last: number | null }>(
							"SELECT max(created_at) AS last FROM wake_batches WHERE target_id=? AND wake_class='routine'",
							input.targetId,
						)?.last ?? null)
					: null,
				nextCheckAt: null,
				idleStreak: 0,
			},
		},
		input.nowMs,
	);
	if (selected.kind !== "wake") return null;
	const ids = new Set(selected.groupIds);
	const sorted = groups
		.filter((g) => ids.has(g.group_id))
		.sort((a, b) => {
			const uDiff = urgencyRank(b.urgency) - urgencyRank(a.urgency);
			if (uDiff !== 0) return uDiff;
			if (b.severity !== a.severity) return b.severity - a.severity;
			if (b.unseen_count !== a.unseen_count) return b.unseen_count - a.unseen_count;
			if (b.last_activity_at !== a.last_activity_at) return b.last_activity_at - a.last_activity_at;
			return a.group_id < b.group_id ? -1 : a.group_id > b.group_id ? 1 : 0;
		});

	const shownGroups = sorted.slice(0, maxItems);
	const firstShown = shownGroups[0];
	if (!firstShown) return null;
	const omittedGroups = Math.max(0, sorted.length - shownGroups.length);
	const admittedEvents = shownGroups.reduce((acc, g) => acc + g.unseen_count, 0);

	const groupPlaceholders = shownGroups.map(() => "?").join(", ");
	const shownGroupIds = shownGroups.map((g) => g.group_id);
	const minSeq = shownGroups.reduce((m, g) => Math.min(m, g.earliest_seq), firstShown.earliest_seq);
	const maxSeq = shownGroups.reduce((m, g) => Math.max(m, g.latest_seq), firstShown.latest_seq);
	const batchId = deriveBatchId(input.targetId, wakeClass, minSeq, maxSeq);

	const utcIso = new Date(input.nowMs).toISOString();
	const lines: string[] = [
		`<hudson_wake batch_id="${batchId}" target="${input.targetId}" class="${wakeClass}" utc="${utcIso}" tz="${escapeWakeField(input.timezone ?? "UTC")}" groups="${shownGroups.length}" total_open="${sorted.length}" events="${admittedEvents}">`,
		"## Event digest",
	];
	for (const g of shownGroups) {
		lines.push(
			`- [${g.urgency}/s${g.severity}] ${g.group_id} (${escapeWakeField(g.source_id)} / ${escapeWakeField(g.fingerprint)}): ${g.unseen_count} new (${g.event_count} total), ${escapeWakeField(g.subject)}; latest=${escapeWakeField(g.latest_event_id ?? "none")}`,
		);
	}
	if (omittedGroups > 0) {
		lines.push(
			`... ${omittedGroups} additional groups deferred to subsequent wakes (bounded at ${maxItems} items).`,
		);
	}
	lines.push("</hudson_wake>");
	const renderText = lines.join("\n");
	const renderBytes = new TextEncoder().encode(renderText);
	const renderHash = hexEncode(sha256(renderBytes));

	tx.run(
		`INSERT INTO wake_batches(
				batch_id, target_id, wake_class, min_seq, max_seq, state,
				delivery_count, item_count, event_count, render_text, render_hash, created_at, updated_at
			) VALUES(?, ?, ?, ?, ?, 'open', 0, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(batch_id) DO UPDATE SET
				state = 'open',
				min_seq = excluded.min_seq,
				max_seq = excluded.max_seq,
				item_count = excluded.item_count,
				event_count = excluded.event_count,
				render_text = excluded.render_text,
				render_hash = excluded.render_hash,
				updated_at = excluded.updated_at`,
		batchId,
		input.targetId,
		wakeClass,
		minSeq,
		maxSeq,
		shownGroups.length,
		admittedEvents,
		renderText,
		renderHash,
		input.nowMs,
		input.nowMs,
	);

	// invariant(AD-31/Batches): only mark groups actually admitted into this bounded batch as seen; overflow groups remain unseen for subsequent wakes.
	for (const g of shownGroups) {
		tx.run(
			"UPDATE event_groups SET unseen_count = unseen_count-? WHERE group_id = ?",
			g.unseen_count,
			g.group_id,
		);
	}
	const claimed = tx.run(
		`UPDATE wake_items
			 SET state = 'claimed', batch_id = ?
			 WHERE target_id = ? AND state = 'held'
				AND (kind='emergency')=? AND seq IN (
					SELECT seq FROM (${cohortSql}) WHERE cohort=? AND event_group IN (${groupPlaceholders})
				)`,
		batchId,
		input.targetId,
		emergencyOnly,
		cohort,
		...shownGroupIds,
	);
	if (claimed.changes !== admittedEvents)
		throw new Error("The claimed wake count does not match the admitted events.");
	tx.run(
		`INSERT INTO wake_ledger(id, target_id, state, payload_json, created_at, updated_at)
			 VALUES(?, ?, 'pending', ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				state = 'pending',
				payload_json = excluded.payload_json,
				updated_at = excluded.updated_at`,
		batchId,
		input.targetId,
		canonicalJson({
			batchId,
			wakeClass: wakeClass,
			itemCount: shownGroups.length,
			eventCount: admittedEvents,
			renderHash,
		}),
		input.nowMs,
		input.nowMs,
	);

	if (input.publish) {
		tx.run(
			"INSERT INTO executive_room_notices VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
			batchId,
			wakeClass === "immediate" ? "alert" : "digest",
			canonicalJson({
				groups: shownGroups.map((g) => groupNotice(tx, g, batchId)),
				eventCount: admittedEvents,
			}),
			'["owner"]',
			input.nowMs,
		);
		tx.run("UPDATE wake_batches SET state='done',delivery_count=1 WHERE batch_id=?", batchId);
		tx.run("UPDATE wake_items SET state='done' WHERE batch_id=?", batchId);
		tx.run("UPDATE wake_ledger SET state='done' WHERE id=?", batchId);
	}
	return {
		batchId,
		targetId: input.targetId,
		wakeClass: wakeClass,
		minSeq,
		maxSeq,
		itemCount: shownGroups.length,
		eventCount: admittedEvents,
		renderText,
		renderHash,
		estimatedTokens: estimatedWakeTokens(renderBytes.byteLength),
	};
}
export function claimWakeBatch(
	conn: SqliteConnection,
	input: WakeClaim,
): Effect.Effect<ClaimedWakeBatch | null, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "wake_claim_batch", (tx) => claimWakeSync(tx, input)).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function settleWakeBatch(
	conn: SqliteConnection,
	batchId: string,
	state: "done" | "stopped",
	nowMs: number,
): Effect.Effect<boolean, ProjectStorageError | RefusalSignal> {
	return runSyncSavepointOutcome(conn, "wake_settle", (tx) => {
		assertProjectHomeWritableSync(tx);
		const res = tx.run(
			"UPDATE wake_batches SET state = ?, delivery_count = delivery_count + 1, updated_at = ? WHERE batch_id = ?",
			state,
			nowMs,
			batchId,
		);
		if (res.changes > 0) {
			tx.run("UPDATE wake_items SET state = ? WHERE batch_id = ?", state, batchId);
			tx.run(
				"UPDATE wake_ledger SET state = ?, updated_at = ? WHERE id = ?",
				state,
				nowMs,
				batchId,
			);
		}
		return res.changes > 0;
	}).pipe(
		Effect.flatMap((o) =>
			o.ok
				? Effect.succeed(o.value)
				: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
		),
	);
}

export function runQuietWakeTick(
	conn: SqliteConnection,
	targetId: EventTargetId,
	nowMs: number,
): Effect.Effect<
	{
		readonly claimed: ClaimedWakeBatch | null;
		readonly accumulation: WakeAccumulationSnapshot;
		readonly resolvedGroups: number;
	},
	ProjectStorageError | StoreError | RefusalSignal
> {
	return Effect.gen(function* () {
		const resolvedGroups = yield* runSyncSavepointOutcome(conn, "wake_quiet_housekeeping", (tx) => {
			assertProjectHomeWritableSync(tx);
			const cutoff = nowMs - GROUP_INACTIVE_RESOLVE_MS;
			const res = tx.run(
				`UPDATE event_groups
				 SET state = 'resolved'
				 WHERE target_id = ? AND state = 'open' AND unseen_count = 0 AND last_activity_at <= ? AND NOT EXISTS(SELECT 1 FROM wake_items w JOIN ingested_events e USING(seq) WHERE e.group_id=event_groups.group_id AND w.state='held')`,
				targetId,
				cutoff,
			);
			return res.changes;
		}).pipe(
			Effect.flatMap((o) =>
				o.ok
					? Effect.succeed(o.value)
					: Effect.fail(new RefusalSignal(o.refusal.code, { detail: o.refusal.detail })),
			),
		);

		const claimed = yield* claimWakeBatch(conn, {
			targetId,
			wakeClass: "routine",
			nowMs,
		});
		const accumulation = yield* inspectWakeAccumulation(conn, targetId);
		return { claimed, accumulation, resolvedGroups };
	});
}

export function inspectWakeAccumulation(
	conn: SqliteConnection,
	targetId: string,
): Effect.Effect<WakeAccumulationSnapshot, StoreError> {
	return conn.readQueryOnly((tx) => {
		const openBatches =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_batches WHERE target_id = ? AND state NOT IN ('done', 'stopped')",
				targetId,
			)?.cnt ?? 0;
		const heldRows =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_items WHERE target_id = ? AND state = 'held'",
				targetId,
			)?.cnt ?? 0;
		const pendingLedgerRows =
			tx.get<{ readonly cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM wake_ledger WHERE target_id = ? AND state = 'pending'",
				targetId,
			)?.cnt ?? 0;
		return { openBatches, heldRows, pendingLedgerRows };
	});
}
