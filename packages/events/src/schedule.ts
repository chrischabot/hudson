import { sha256 } from "@hudson/protocol/crypto";
import { NonNegativeInt, PositiveInt, ScheduleId } from "@hudson/protocol/ids";
import { args, stored } from "@hudson/protocol/schema";
import type { Temporal } from "@js-temporal/polyfill";
import { Cron } from "croner";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RRule } from "rrule";
import { calendar, IanaZoneSchema, resolveCanonicalIanaZone } from "./calendar.ts";
import {
	createOccurrenceIdentity,
	deriveOccurrenceKey,
	type OccurrenceIdentity,
	type OccurrenceKey,
} from "./ids.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const MAX_SCHEDULE_JITTER_MS = 5 * MINUTE_MS;
const MIN_CATCH_UP_WINDOW_MS = 2 * MINUTE_MS;
const DEFAULT_CATCH_UP_CEILING_MS = 2 * HOUR_MS;
const BRIEFING_CATCH_UP_CEILING_MS = 4 * HOUR_MS;

const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const ScheduleMinutes = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));

const ScheduleSpecInSchema = args({ in: ScheduleMinutes });
const ScheduleSpecAtSchema = args({ at: NonEmptyText });
const ScheduleSpecEverySchema = args({ every: ScheduleMinutes });
const ScheduleSpecCronSchema = args({ cron: NonEmptyText });
const ScheduleSpecRRuleSchema = args({ rrule: NonEmptyText });

export const ScheduleSpecSchema = Schema.Union([
	ScheduleSpecInSchema,
	ScheduleSpecAtSchema,
	ScheduleSpecEverySchema,
	ScheduleSpecCronSchema,
	ScheduleSpecRRuleSchema,
]);
export type ScheduleSpec = Schema.Schema.Type<typeof ScheduleSpecSchema>;

const StoredScheduleSpecSchema = Schema.Union([
	stored({ in: ScheduleMinutes }),
	stored({ at: NonEmptyText }),
	stored({ every: ScheduleMinutes }),
	stored({ cron: NonEmptyText }),
	stored({ rrule: NonEmptyText }),
]);

const CatchUpSchema = Schema.Literals(["none", "once"]);
type CatchUp = Schema.Schema.Type<typeof CatchUpSchema>;

const ScheduleLifecycleStateSchema = Schema.Literals(["active", "paused", "ended"]);
type ScheduleLifecycleState = Schema.Schema.Type<typeof ScheduleLifecycleStateSchema>;

interface ScheduleOptions {
	readonly zone?: string;
	readonly createdAt?: number;
	readonly id?: string;
	readonly hostId?: string;
	readonly exact?: boolean;
	readonly briefing?: boolean;
}

interface ScheduleFire {
	readonly slot: number;
	readonly at: number;
}

interface QuietBoundary {
	readonly date: string;
	readonly zone: string;
	readonly at: number;
}

const PersistedScheduleStateSchema = stored({
	scheduleId: ScheduleId,
	spec: StoredScheduleSpecSchema,
	timezone: IanaZoneSchema,
	exact: Schema.Boolean,
	briefing: Schema.Boolean,
	catchUp: CatchUpSchema,
	state: ScheduleLifecycleStateSchema,
	createdAtMs: NonNegativeInt,
	endsAtMs: Schema.NullOr(NonNegativeInt),
	removedAtMs: Schema.NullOr(NonNegativeInt),
	lastRunAtMs: Schema.NullOr(NonNegativeInt),
	pendingSlotMs: Schema.NullOr(NonNegativeInt),
	nextDeadlineMs: Schema.NullOr(NonNegativeInt),
	runCount: NonNegativeInt,
	maxRuns: Schema.NullOr(PositiveInt),
	jitterKey: Schema.optionalKey(NonEmptyText),
});
type PersistedScheduleState = Schema.Schema.Type<typeof PersistedScheduleStateSchema>;

interface CreateScheduleStateInput {
	readonly scheduleId: ScheduleId;
	readonly spec: ScheduleSpec;
	readonly timezone: string;
	readonly exact?: boolean;
	readonly briefing?: boolean;
	readonly catchUp?: CatchUp | "one";
	readonly endsAtMs?: number | null;
	readonly maxRuns?: number | null;
	readonly jitterKey?: string;
}

interface ScheduleTransitionResult {
	readonly state: PersistedScheduleState;
	readonly changed: boolean;
}

interface DueOccurrence {
	readonly identity: OccurrenceIdentity;
	readonly occurrenceKey: OccurrenceKey;
	readonly scheduleId: ScheduleId;
	readonly slotMs: number;
	readonly deadlineMs: number;
	readonly firedAtMs: number;
	readonly runNumber: number;
	readonly exact: boolean;
}

interface SkippedWindow {
	readonly firstAtMs: number;
	readonly throughAtMs: number;
}

interface RecomputeScheduleResult {
	readonly state: PersistedScheduleState;
	readonly due: DueOccurrence | null;
	readonly skipped: SkippedWindow | null;
}

const ScheduleErrorCodeSchema = Schema.Literals([
	"invalid_schedule",
	"invalid_timezone",
	"invalid_window",
	"invalid_jitter",
	"invalid_transition",
	"slot_mismatch",
]);
type ScheduleErrorCode = Schema.Schema.Type<typeof ScheduleErrorCodeSchema>;

class ScheduleError extends Schema.TaggedError<ScheduleError>()("ScheduleError", {
	code: ScheduleErrorCodeSchema,
	message: Schema.String,
	scheduleId: Schema.optionalKey(Schema.String),
}) {}

class CodedScheduleRangeError extends RangeError {
	readonly code: ScheduleErrorCode;
	constructor(code: ScheduleErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

const utf8 = new TextEncoder();

function validateZoneOrThrow(zone: string): string {
	const canonical = resolveCanonicalIanaZone(zone);
	if (canonical === null) {
		throw new CodedScheduleRangeError("invalid_timezone", `Invalid IANA timezone: ${zone}`);
	}
	return canonical;
}

const instant = (ms: number): Temporal.Instant =>
	calendar.Temporal.Instant.fromEpochMilliseconds(ms);

const wall = (ms: number, zone: string): Temporal.PlainDateTime =>
	instant(ms).toZonedDateTimeISO(zone).toPlainDateTime();

export function resolveLocalTime(local: Temporal.PlainDateTime, zone: string): number {
	const canonicalZone = validateZoneOrThrow(zone);
	// invariant(AD-31 R9): repeated civil time resolves to the earlier occurrence; skipped civil time resolves to the next valid transition
	const first = local.toZonedDateTime(canonicalZone, { disambiguation: "earlier" });
	if (first.toPlainDateTime().equals(local)) return first.epochMilliseconds;
	const transition = first.getTimeZoneTransition("next");
	if (!transition) throw new RangeError("Missing time-zone transition");
	return transition.epochMilliseconds;
}

function latestQuietBoundary(now: number, zone: string, start: string): QuietBoundary {
	const canonicalZone = validateZoneOrThrow(zone);
	const today = wall(now, canonicalZone).toPlainDate();
	const time = calendar.Temporal.PlainTime.from(start);
	const candidate = resolveLocalTime(today.toPlainDateTime(time), canonicalZone);
	if (candidate <= now) return { date: today.toString(), zone, at: candidate };
	const yesterday = today.subtract({ days: 1 });
	return {
		date: yesterday.toString(),
		zone,
		at: resolveLocalTime(yesterday.toPlainDateTime(time), canonicalZone),
	};
}

function localStamp(ms: number, zone: string): number {
	return wall(ms, zone).toZonedDateTime("UTC").epochMilliseconds;
}

function durationMs(minutes: number): number {
	const ms = minutes * MINUTE_MS;
	if (!Number.isSafeInteger(ms) || ms < MINUTE_MS) {
		throw new CodedScheduleRangeError(
			"invalid_schedule",
			"A schedule interval is at least one minute",
		);
	}
	return ms;
}

export function scheduleJitter(
	id: string,
	maximum = MAX_SCHEDULE_JITTER_MS,
	hostId?: string,
): number {
	if (!Number.isSafeInteger(maximum) || maximum < 0)
		throw new CodedScheduleRangeError("invalid_jitter", "Invalid jitter range");
	// invariant(AD-31 R9): SHA-256 over (hostId, scheduleId) mod (maximum + 1) yields deterministic 0..300_000 ms phase jitter.
	const digest = sha256(
		utf8.encode(hostId !== undefined && hostId.length > 0 ? `${hostId}\0${id}` : id),
	);
	return (
		new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0, false) %
		(maximum + 1)
	);
}

interface Pattern {
	readonly next: (after: number) => number | null;
	readonly period?: number;
	readonly previous?: (slot: number) => number | null;
	readonly oneShot?: boolean;
}

function floating(zone: string, step: (from: Date) => Date | null): Pattern {
	return {
		next(after) {
			let cursor = new Date(localStamp(after, zone));
			for (;;) {
				const candidate = step(cursor);
				if (!candidate) return null;
				if (candidate.getTime() <= cursor.getTime()) {
					throw new CodedScheduleRangeError("invalid_schedule", "A recurrence did not advance");
				}
				const occurrence = resolveLocalTime(wall(candidate.getTime(), "UTC"), zone);
				if (occurrence > after) return occurrence;
				cursor = candidate;
			}
		},
	};
}

function oneShot(at: number): Pattern {
	return { next: (after) => (at > after ? at : null), oneShot: true };
}

function calendarRule(spec: string, anchor: number, zone: string): Pattern {
	const source = spec
		.trim()
		.replace(/\r?\n[ \t]/gu, "")
		.replaceAll("\r", "");
	const parts = source.split("\n");
	if (
		parts.length > 2 ||
		!parts.some((line) => /^(?:RRULE:)?FREQ=|^(?:RRULE:)?[^:]*;FREQ=/iu.test(line))
	) {
		throw new CodedScheduleRangeError(
			"invalid_schedule",
			"Expected one recurrence rule with an optional DTSTART",
		);
	}
	const options = RRule.parseString(source);
	const explicitUtc = /^DTSTART:\d{8}T\d{6}Z$/imu.test(source);
	const scheduleZone = explicitUtc ? "UTC" : validateZoneOrThrow(options.tzid ?? zone);
	const anchorDate = options.dtstart ?? new Date(localStamp(anchor, scheduleZone));
	if (
		options.freq === undefined ||
		(options.interval !== undefined &&
			(!Number.isInteger(options.interval) || options.interval <= 0)) ||
		(options.count !== undefined && (!Number.isInteger(options.count) || Number(options.count) < 1))
	) {
		throw new CodedScheduleRangeError("invalid_schedule", "Invalid recurrence interval or count");
	}
	const seconds =
		options.bysecond === null || options.bysecond === undefined ? [] : [options.bysecond].flat();
	if (
		(options.freq === RRule.SECONDLY && (options.interval ?? 1) < 60) ||
		new Set(seconds).size > 1
	) {
		throw new CodedScheduleRangeError(
			"invalid_schedule",
			"A schedule may fire at most once per minute",
		);
	}
	const until = options.until;
	const localUntil =
		until && /UNTIL=\d{8}T\d{6}Z/iu.test(source)
			? new Date(localStamp(until.getTime(), scheduleZone))
			: until;
	const rule = new RRule(
		{ ...options, tzid: null, dtstart: anchorDate, until: localUntil ?? null },
		true,
	);
	const recurrence = floating(scheduleZone, (from) => rule.after(from, false));
	return {
		...recurrence,
		previous(slot) {
			const date = rule.before(new Date(localStamp(slot, scheduleZone)), false);
			return date ? resolveLocalTime(wall(date.getTime(), "UTC"), scheduleZone) : null;
		},
	};
}

function canonicalSpecKeyCount(spec: ScheduleSpec): number {
	return (
		Number("in" in spec && spec.in !== undefined) +
		Number("at" in spec && spec.at !== undefined) +
		Number("every" in spec && spec.every !== undefined) +
		Number("cron" in spec && spec.cron !== undefined) +
		Number("rrule" in spec && spec.rrule !== undefined)
	);
}

function compilePattern(spec: ScheduleSpec, anchor: number, zone: string): Pattern {
	const canonicalZone = validateZoneOrThrow(zone);
	if (!Number.isSafeInteger(anchor) || canonicalSpecKeyCount(spec) !== 1) {
		throw new CodedScheduleRangeError("invalid_schedule", "Invalid schedule");
	}
	if ("in" in spec) return oneShot(anchor + durationMs(spec.in));
	if ("at" in spec) {
		const date = spec.at;
		if (/(?:Z|[+-]\d\d:\d\d)$/iu.test(date)) {
			return oneShot(calendar.Temporal.Instant.from(date).epochMilliseconds);
		}
		return oneShot(
			resolveLocalTime(
				calendar.Temporal.PlainDateTime.from(date, { overflow: "reject" }),
				canonicalZone,
			),
		);
	}
	if ("every" in spec) {
		const period = durationMs(spec.every);
		return {
			period,
			next: (after) => anchor + Math.max(1, Math.floor((after - anchor) / period) + 1) * period,
		};
	}
	if ("cron" in spec) {
		if (spec.cron.trim().split(/\s+/u).length !== 5) {
			throw new CodedScheduleRangeError("invalid_schedule", "Cron requires five fields");
		}
		const cron = new Cron(spec.cron, {
			timezone: "UTC",
			mode: "5-part",
			paused: true,
		});
		return floating(canonicalZone, (from) => cron.nextRun(from));
	}
	return calendarRule(spec.rrule, anchor, canonicalZone);
}

function nextFire(p: Pattern, after: number, zone: string, jitter: number): ScheduleFire | null {
	let cursor = after - jitter;
	let best: ScheduleFire | null = null;
	for (;;) {
		const slot = p.next(cursor);
		if (slot === null || (best && slot >= best.at)) return best;
		const at = slot + (jitter && wall(slot, zone).minute === 0 ? jitter : 0);
		if (at > after && (!best || at < best.at)) best = { slot, at };
		if (best?.at === slot) return best;
		cursor = slot;
	}
}

function jitterFor(p: Pattern, options: ScheduleOptions): number {
	return !p.oneShot && options.id && !options.exact
		? scheduleJitter(options.id, MAX_SCHEDULE_JITTER_MS, options.hostId)
		: 0;
}

export function nextFireSlot(
	spec: ScheduleSpec,
	after: number,
	zone: string,
	options: ScheduleOptions = {},
): ScheduleFire | null {
	const canonicalZone = validateZoneOrThrow(zone);
	const p = compilePattern(spec, options.createdAt ?? after, canonicalZone);
	return nextFire(p, after, canonicalZone, jitterFor(p, options));
}

export function next(
	spec: ScheduleSpec,
	after: number,
	zone: string,
	options: ScheduleOptions = {},
): number | null {
	return nextFireSlot(spec, after, zone, options)?.at ?? null;
}

function dueFireSlot(
	spec: ScheduleSpec,
	from: number,
	to: number,
	catchUp: CatchUp,
	options: ScheduleOptions = {},
): ScheduleFire | null {
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) {
		throw new CodedScheduleRangeError("invalid_window", "Invalid downtime window");
	}
	const canonicalZone = validateZoneOrThrow(options.zone ?? "UTC");
	if (catchUp === "none" || from === to) return null;
	const p = compilePattern(spec, options.createdAt ?? from, canonicalZone);
	const ceiling = options.briefing ? BRIEFING_CATCH_UP_CEILING_MS : DEFAULT_CATCH_UP_CEILING_MS;
	const jitter = jitterFor(p, options);
	let cursor = Math.max(from, to - ceiling - 1);
	let last: ScheduleFire | null = null;
	for (;;) {
		const fire = nextFire(p, cursor, canonicalZone, jitter);
		if (!fire || fire.at > to) break;
		last = fire;
		cursor = fire.at;
	}
	if (!last) return null;
	const nextSlot = p.next(last.slot);
	const period =
		p.period ??
		(nextSlot === null
			? last.slot - (p.previous?.(last.slot) ?? options.createdAt ?? from)
			: nextSlot - last.slot);
	const windowMs =
		options.briefing || p.oneShot
			? ceiling
			: Math.max(MIN_CATCH_UP_WINDOW_MS, Math.min(ceiling, period / 2));
	return to - last.at <= windowMs ? last : null;
}

export function due(
	spec: ScheduleSpec,
	from: number,
	to: number,
	catchUp: CatchUp,
	options: ScheduleOptions = {},
): number | null {
	return dueFireSlot(spec, from, to, catchUp, options)?.at ?? null;
}

function normalizeCatchUp(catchUp: CatchUp | "one" | undefined): CatchUp {
	return catchUp === "none" ? "none" : "once";
}

function scheduleOptionsFor(state: PersistedScheduleState): ScheduleOptions {
	return {
		zone: state.timezone,
		createdAt: state.createdAtMs,
		id: state.jitterKey ?? state.scheduleId,
		exact: state.exact,
		briefing: state.briefing,
	};
}

function deadlineForPendingSlot(state: PersistedScheduleState, slotMs: number): number {
	const canonicalZone = validateZoneOrThrow(state.timezone);
	const p = compilePattern(state.spec, state.createdAtMs, canonicalZone);
	const jitter = jitterFor(p, scheduleOptionsFor(state));
	return slotMs + (jitter && wall(slotMs, canonicalZone).minute === 0 ? jitter : 0);
}

function pickBoundedDeadline(candidate: number | null, endsAtMs: number | null): number | null {
	if (candidate === null) return null;
	if (endsAtMs !== null && candidate > endsAtMs) return null;
	return candidate;
}

function createScheduleState(
	input: CreateScheduleStateInput,
	nowMs: number,
): PersistedScheduleState {
	if (!Number.isSafeInteger(nowMs) || nowMs < 0)
		throw new CodedScheduleRangeError("invalid_schedule", "Invalid creation timestamp");
	const endsAtMs = input.endsAtMs ?? null;
	if (endsAtMs !== null && (!Number.isSafeInteger(endsAtMs) || endsAtMs < 0))
		throw new CodedScheduleRangeError("invalid_schedule", "Invalid schedule end timestamp");
	const maxRuns = input.maxRuns ?? null;
	if (maxRuns !== null && (!Number.isSafeInteger(maxRuns) || maxRuns < 1))
		throw new CodedScheduleRangeError("invalid_schedule", "Invalid schedule run limit");
	const canonicalZone = validateZoneOrThrow(input.timezone);
	const exact = input.exact ?? false;
	const briefing = input.briefing ?? false;
	const catchUp = normalizeCatchUp(input.catchUp);
	const jitterId = input.jitterKey ?? input.scheduleId;
	const first = next(input.spec, nowMs, canonicalZone, {
		createdAt: nowMs,
		id: jitterId,
		exact,
		briefing,
	});
	const nextDeadlineMs = pickBoundedDeadline(first, endsAtMs);
	const active = nextDeadlineMs !== null;
	return {
		scheduleId: input.scheduleId,
		spec: input.spec,
		timezone: canonicalZone,
		exact,
		briefing,
		catchUp,
		state: active ? "active" : "ended",
		createdAtMs: nowMs,
		endsAtMs,
		removedAtMs: null,
		lastRunAtMs: null,
		pendingSlotMs: null,
		nextDeadlineMs,
		runCount: 0,
		maxRuns,
		...(input.jitterKey !== undefined ? { jitterKey: input.jitterKey } : {}),
	};
}

function pauseScheduleState(current: PersistedScheduleState): ScheduleTransitionResult {
	if (current.state !== "active") return { state: current, changed: false };
	return {
		state: { ...current, state: "paused", pendingSlotMs: null, nextDeadlineMs: null },
		changed: true,
	};
}

function resumeScheduleState(
	current: PersistedScheduleState,
	nowMs: number,
): ScheduleTransitionResult {
	if (current.state !== "paused" || current.removedAtMs !== null) {
		return { state: current, changed: false };
	}
	const limitReached = current.maxRuns !== null && current.runCount >= current.maxRuns;
	let nextDeadlineMs: number | null = null;
	if (!limitReached) {
		const future = next(
			current.spec,
			nowMs,
			validateZoneOrThrow(current.timezone),
			scheduleOptionsFor(current),
		);
		nextDeadlineMs = pickBoundedDeadline(future, current.endsAtMs);
	}
	const nextState: ScheduleLifecycleState = nextDeadlineMs !== null ? "active" : "ended";
	return {
		state: {
			...current,
			state: nextState,
			pendingSlotMs: null,
			nextDeadlineMs,
		},
		changed: true,
	};
}

function cancelScheduleState(
	current: PersistedScheduleState,
	nowMs: number,
): ScheduleTransitionResult {
	if (current.state === "ended" && current.removedAtMs !== null) {
		return { state: current, changed: false };
	}
	return {
		state: {
			...current,
			state: "ended",
			removedAtMs: current.removedAtMs ?? nowMs,
			pendingSlotMs: null,
			nextDeadlineMs: null,
		},
		changed: true,
	};
}

function recomputeScheduleState(
	current: PersistedScheduleState,
	nowMs: number,
	mode: "timer" | "resume",
): RecomputeScheduleResult {
	if (current.state !== "active" || current.removedAtMs !== null) {
		return { state: current, due: null, skipped: null };
	}

	if (current.pendingSlotMs !== null) {
		const slotMs = current.pendingSlotMs;
		const identity = createOccurrenceIdentity(current.scheduleId, slotMs);
		const deadlineMs = deadlineForPendingSlot(current, slotMs);
		return {
			state: current,
			due: {
				identity,
				occurrenceKey: identity.occurrenceKey,
				scheduleId: current.scheduleId,
				slotMs,
				deadlineMs,
				firedAtMs: nowMs,
				runNumber: current.runCount + 1,
				exact: current.exact,
			},
			skipped: null,
		};
	}

	const options = scheduleOptionsFor(current);
	const zone = validateZoneOrThrow(current.timezone);
	const effectiveDeadline =
		current.nextDeadlineMs !== null
			? current.nextDeadlineMs
			: pickBoundedDeadline(
					next(current.spec, current.lastRunAtMs ?? current.createdAtMs, zone, options),
					current.endsAtMs,
				);

	if (effectiveDeadline === null) {
		return {
			state: {
				...current,
				state: "ended",
				nextDeadlineMs: null,
			},
			due: null,
			skipped: null,
		};
	}

	if (effectiveDeadline > nowMs) {
		const updated =
			current.nextDeadlineMs === effectiveDeadline
				? current
				: { ...current, nextDeadlineMs: effectiveDeadline };
		return { state: updated, due: null, skipped: null };
	}

	const through = current.endsAtMs === null ? nowMs : Math.min(nowMs, current.endsAtMs);
	const windowStart = Math.max(0, effectiveDeadline - 1);
	const windowEnd = Math.max(windowStart, through);
	const catchUpMode: CatchUp = mode === "timer" ? "once" : current.catchUp;

	const fired =
		mode === "timer" && effectiveDeadline === nowMs
			? (dueFireSlot(current.spec, windowStart, nowMs, "once", options) ?? {
					slot: effectiveDeadline,
					at: effectiveDeadline,
				})
			: dueFireSlot(current.spec, windowStart, windowEnd, catchUpMode, options);

	const future = next(current.spec, nowMs, zone, options);
	const nextDeadlineMs = pickBoundedDeadline(future, current.endsAtMs);
	const limitReached = current.maxRuns !== null && current.runCount >= current.maxRuns;

	if (fired === null || limitReached) {
		const ended = nextDeadlineMs === null || limitReached;
		return {
			state: {
				...current,
				nextDeadlineMs: ended ? null : nextDeadlineMs,
				state: ended ? "ended" : "active",
			},
			due: null,
			skipped: { firstAtMs: effectiveDeadline, throughAtMs: nowMs },
		};
	}

	const identity = createOccurrenceIdentity(current.scheduleId, fired.slot);
	return {
		state: {
			...current,
			pendingSlotMs: fired.slot,
			nextDeadlineMs,
		},
		due: {
			identity,
			occurrenceKey: identity.occurrenceKey,
			scheduleId: current.scheduleId,
			slotMs: fired.slot,
			deadlineMs: fired.at,
			firedAtMs: nowMs,
			runNumber: current.runCount + 1,
			exact: current.exact,
		},
		skipped: null,
	};
}

function completeOccurrenceState(
	current: PersistedScheduleState,
	slotMs: number,
	completedAtMs: number,
): PersistedScheduleState {
	if (current.pendingSlotMs !== slotMs) {
		throw new CodedScheduleRangeError(
			"slot_mismatch",
			`Pending slot mismatch for ${current.scheduleId}: expected ${String(current.pendingSlotMs)}, got ${String(slotMs)}`,
		);
	}
	const nextRunCount = current.runCount + 1;
	const ended =
		current.nextDeadlineMs === null ||
		(current.maxRuns !== null && nextRunCount >= current.maxRuns);
	return {
		...current,
		pendingSlotMs: null,
		runCount: nextRunCount,
		lastRunAtMs: completedAtMs,
		nextDeadlineMs: ended ? null : current.nextDeadlineMs,
		state: ended ? "ended" : "active",
	};
}

function earliestActiveDeadline(states: readonly PersistedScheduleState[]): number | null {
	let earliest: number | null = null;
	for (const item of states) {
		if (item.state !== "active" || item.removedAtMs !== null) continue;
		let candidate: number | null = null;
		if (item.pendingSlotMs !== null) {
			try {
				candidate = deadlineForPendingSlot(item, item.pendingSlotMs);
			} catch {
				candidate =
					Number.isSafeInteger(item.pendingSlotMs) && item.pendingSlotMs >= 0
						? item.pendingSlotMs
						: null;
			}
		} else {
			candidate = item.nextDeadlineMs;
		}
		if (candidate === null || !Number.isSafeInteger(candidate) || candidate < 0) continue;
		if (earliest === null || candidate < earliest) earliest = candidate;
	}
	return earliest;
}

function mapScheduleError(error: unknown, scheduleId?: string): ScheduleError {
	if (error instanceof ScheduleError) return error;
	if (error instanceof CodedScheduleRangeError) {
		return new ScheduleError({
			code: error.code,
			message: error.message,
			...(scheduleId !== undefined ? { scheduleId } : {}),
		});
	}
	const message = error instanceof Error ? error.message : String(error);
	return new ScheduleError({
		code: "invalid_schedule",
		message,
		...(scheduleId !== undefined ? { scheduleId } : {}),
	});
}

interface ScheduleEngineService {
	readonly nowMs: () => Effect.Effect<number>;
	readonly next: (
		spec: ScheduleSpec,
		timezone: string,
		options?: ScheduleOptions,
	) => Effect.Effect<number | null, ScheduleError>;
	readonly nextAfter: (
		spec: ScheduleSpec,
		afterMs: number,
		timezone: string,
		options?: ScheduleOptions,
	) => Effect.Effect<number | null, ScheduleError>;
	readonly nextFire: (
		spec: ScheduleSpec,
		afterMs: number,
		timezone: string,
		options?: ScheduleOptions,
	) => Effect.Effect<ScheduleFire | null, ScheduleError>;
	readonly due: (
		spec: ScheduleSpec,
		fromMs: number,
		toMs: number,
		catchUp: CatchUp,
		options?: ScheduleOptions,
	) => Effect.Effect<number | null, ScheduleError>;
	readonly resolveLocalTime: (
		local: Temporal.PlainDateTime,
		timezone: string,
	) => Effect.Effect<number, ScheduleError>;
	readonly latestQuietBoundary: (
		timezone: string,
		start: string,
		nowMs?: number,
	) => Effect.Effect<QuietBoundary, ScheduleError>;
	readonly jitter: (
		scheduleId: string,
		maxJitterMs?: number,
		hostId?: string,
	) => Effect.Effect<number, ScheduleError>;
	readonly occurrenceKey: (
		scheduleId: ScheduleId,
		slotMs: number,
	) => Effect.Effect<OccurrenceKey, ScheduleError>;
	readonly create: (
		input: CreateScheduleStateInput,
	) => Effect.Effect<PersistedScheduleState, ScheduleError>;
	readonly pause: (
		state: PersistedScheduleState,
	) => Effect.Effect<ScheduleTransitionResult, ScheduleError>;
	readonly resume: (
		state: PersistedScheduleState,
	) => Effect.Effect<ScheduleTransitionResult, ScheduleError>;
	readonly cancel: (
		state: PersistedScheduleState,
	) => Effect.Effect<ScheduleTransitionResult, ScheduleError>;
	readonly recompute: (
		state: PersistedScheduleState,
		mode: "timer" | "resume",
	) => Effect.Effect<RecomputeScheduleResult, ScheduleError>;
	readonly completeOccurrence: (
		state: PersistedScheduleState,
		slotMs: number,
	) => Effect.Effect<PersistedScheduleState, ScheduleError>;
	readonly earliestDeadline: (
		states: readonly PersistedScheduleState[],
	) => Effect.Effect<number | null>;
}

export class ScheduleEngine extends Context.Service<ScheduleEngine, ScheduleEngineService>()(
	"@hudson/events/ScheduleEngine",
) {}

function makeScheduleEngine(clock: Clock.Clock): ScheduleEngineService {
	const readNow = (): Effect.Effect<number> => clock.currentTimeMillis;

	return {
		nowMs: readNow,
		next: (spec, timezone, options) =>
			readNow().pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => next(spec, now, timezone, options),
						catch: (error) => mapScheduleError(error, options?.id),
					}),
				),
			),
		nextAfter: (spec, afterMs, timezone, options) =>
			Effect.try({
				try: () => next(spec, afterMs, timezone, options),
				catch: (error) => mapScheduleError(error, options?.id),
			}),
		nextFire: (spec, afterMs, timezone, options) =>
			Effect.try({
				try: () => nextFireSlot(spec, afterMs, timezone, options),
				catch: (error) => mapScheduleError(error, options?.id),
			}),
		due: (spec, fromMs, toMs, catchUp, options) =>
			Effect.try({
				try: () => due(spec, fromMs, toMs, catchUp, options),
				catch: (error) => mapScheduleError(error, options?.id),
			}),
		resolveLocalTime: (local, timezone) =>
			Effect.try({
				try: () => resolveLocalTime(local, timezone),
				catch: (error) => mapScheduleError(error),
			}),
		latestQuietBoundary: (timezone, start, explicitNowMs) =>
			(explicitNowMs !== undefined ? Effect.succeed(explicitNowMs) : readNow()).pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => latestQuietBoundary(now, timezone, start),
						catch: (error) => mapScheduleError(error),
					}),
				),
			),
		jitter: (scheduleId, maxJitterMs, hostId) =>
			Effect.try({
				try: () => scheduleJitter(scheduleId, maxJitterMs, hostId),
				catch: (error) => mapScheduleError(error, scheduleId),
			}),
		occurrenceKey: (scheduleId, slotMs) =>
			Effect.try({
				try: () => deriveOccurrenceKey(scheduleId, slotMs),
				catch: (error) => mapScheduleError(error, scheduleId),
			}),
		create: (input) =>
			readNow().pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => createScheduleState(input, now),
						catch: (error) => mapScheduleError(error, input.scheduleId),
					}),
				),
			),
		pause: (state) => Effect.succeed(pauseScheduleState(state)),
		resume: (state) =>
			readNow().pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => resumeScheduleState(state, now),
						catch: (error) => mapScheduleError(error, state.scheduleId),
					}),
				),
			),
		cancel: (state) => readNow().pipe(Effect.map((now) => cancelScheduleState(state, now))),
		recompute: (state, mode) =>
			readNow().pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => recomputeScheduleState(state, now, mode),
						catch: (error) => mapScheduleError(error, state.scheduleId),
					}),
				),
			),
		completeOccurrence: (state, slotMs) =>
			readNow().pipe(
				Effect.flatMap((now) =>
					Effect.try({
						try: () => completeOccurrenceState(state, slotMs, now),
						catch: (error) => mapScheduleError(error, state.scheduleId),
					}),
				),
			),
		earliestDeadline: (states) => Effect.sync(() => earliestActiveDeadline(states)),
	};
}

export const ScheduleEngineLive: Layer.Layer<ScheduleEngine> = Layer.effect(
	ScheduleEngine,
	Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		return makeScheduleEngine(clock);
	}),
);
