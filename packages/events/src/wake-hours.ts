import { stored } from "@hudson/protocol/schema";
import type { Temporal } from "@js-temporal/polyfill";
import * as Schema from "effect/Schema";
import {
	type BusyFocusWindow,
	type CalendarWindowKind,
	calendar,
	IanaZoneSchema,
	mergeUnifiedBusySpans,
} from "./calendar.ts";
import { resolveLocalTime } from "./schedule.ts";

const HHMM_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

export const LocalTimeHhMmSchema = Schema.String.pipe(Schema.check(Schema.isPattern(HHMM_REGEX)));

const DAYS_OF_WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DayOfWeekSchema = Schema.Literals(DAYS_OF_WEEK);
type DayOfWeek = Schema.Schema.Type<typeof DayOfWeekSchema>;

const ISO_WEEKDAY_TO_DAY: Readonly<Record<number, DayOfWeek>> = {
	1: "mon",
	2: "tue",
	3: "wed",
	4: "thu",
	5: "fri",
	6: "sat",
	7: "sun",
};

const DailyHoursWindowSchema = stored({
	start: LocalTimeHhMmSchema,
	end: LocalTimeHhMmSchema,
});
type DailyHoursWindow = Schema.Schema.Type<typeof DailyHoursWindowSchema>;

const QuietHoursRuleSchema = stored({
	start: LocalTimeHhMmSchema,
	end: LocalTimeHhMmSchema,
	days: Schema.optionalKey(Schema.Array(DayOfWeekSchema)),
	label: Schema.optionalKey(Schema.String),
});
type QuietHoursRule = Schema.Schema.Type<typeof QuietHoursRuleSchema>;

const QuietHoursPolicySchema = stored({
	timezone: IanaZoneSchema,
	windows: Schema.Array(QuietHoursRuleSchema),
	allowUrgent: Schema.optionalKey(Schema.Boolean),
});
type QuietHoursPolicy = Schema.Schema.Type<typeof QuietHoursPolicySchema>;

interface DailyHoursStatus {
	readonly inside: boolean;
	readonly nextChangeAt: number;
}

interface QuietInterval {
	readonly startMs: number;
	readonly endMs: number;
	readonly labels: readonly string[];
}

interface QuietHoursEvaluationOptions {
	readonly urgent?: boolean;
}

interface QuietHoursEvaluation {
	readonly inside: boolean;
	readonly inQuietWindow: boolean;
	readonly urgentAllowed: boolean;
	readonly bypassedByUrgent: boolean;
	readonly continuousQuiet: boolean;
	readonly nextChangeAtMs: number | null;
	readonly nextWakeAtMs: number | null;
	readonly activeWindow: QuietInterval | null;
}

interface WakeBoundaryEvaluation {
	readonly inside: boolean;
	readonly insideQuietHours: boolean;
	readonly insideCalendarWindow: boolean;
	readonly bypassedByUrgent: boolean;
	readonly continuousQuiet: boolean;
	readonly nextWakeAtMs: number | null;
	readonly nextChangeAtMs: number | null;
}

const DEFAULT_HORIZON_DAYS = 8;

function localDate(nowMs: number, timezone: string): Temporal.PlainDate {
	return calendar.Temporal.Instant.fromEpochMilliseconds(nowMs)
		.toZonedDateTimeISO(timezone)
		.toPlainDate();
}

export function nextLocalMidnight(nowMs: number, timezone: string): number {
	const tomorrow = localDate(nowMs, timezone).add({ days: 1 });
	return resolveLocalTime(tomorrow.toPlainDateTime(), timezone);
}

function localBoundaryMs(date: Temporal.PlainDate, time: string, timezone: string): number {
	return resolveLocalTime(date.toPlainDateTime(calendar.Temporal.PlainTime.from(time)), timezone);
}

export function dailyHours(
	nowMs: number,
	timezone: string,
	hours: DailyHoursWindow,
): DailyHoursStatus {
	const day = localDate(nowMs, timezone);
	const start = localBoundaryMs(day, hours.start, timezone);
	const wraps = hours.end < hours.start;
	const end = localBoundaryMs(wraps ? day.add({ days: 1 }) : day, hours.end, timezone);
	if (nowMs >= start && nowMs < end) return { inside: true, nextChangeAt: end };
	if (nowMs < start && wraps) {
		const previousEnd = localBoundaryMs(day, hours.end, timezone);
		if (nowMs < previousEnd) return { inside: true, nextChangeAt: previousEnd };
	}
	return {
		inside: false,
		nextChangeAt:
			nowMs < start ? start : localBoundaryMs(day.add({ days: 1 }), hours.start, timezone),
	};
}

function ruleAppliesToDate(rule: QuietHoursRule, date: Temporal.PlainDate): boolean {
	if (rule.days === undefined) return true;
	if (rule.days.length === 0) return false;
	const dayName = ISO_WEEKDAY_TO_DAY[date.dayOfWeek];
	return dayName !== undefined && rule.days.includes(dayName);
}

function mergeQuietIntervals(intervals: readonly QuietInterval[]): QuietInterval[] {
	if (intervals.length === 0) return [];
	const sorted = [...intervals].sort((a, b) =>
		a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs,
	);
	const merged: QuietInterval[] = [];
	for (const current of sorted) {
		const prev = merged[merged.length - 1];
		if (prev !== undefined && current.startMs <= prev.endMs) {
			const combinedLabels = [...new Set([...prev.labels, ...current.labels])].sort();
			merged[merged.length - 1] = {
				startMs: prev.startMs,
				endMs: Math.max(prev.endMs, current.endMs),
				labels: combinedLabels,
			};
		} else {
			merged.push(current);
		}
	}
	return merged;
}

function expandQuietHoursIntervals(
	nowMs: number,
	policy: QuietHoursPolicy,
	horizonDays = DEFAULT_HORIZON_DAYS,
): QuietInterval[] {
	const today = localDate(nowMs, policy.timezone);
	const raw: QuietInterval[] = [];
	for (const rule of policy.windows) {
		if (rule.start === rule.end) continue;
		const wraps = rule.end < rule.start;
		for (let offset = -1; offset <= horizonDays; offset++) {
			const date = today.add({ days: offset });
			if (!ruleAppliesToDate(rule, date)) continue;
			const startMs = localBoundaryMs(date, rule.start, policy.timezone);
			const endDate = wraps ? date.add({ days: 1 }) : date;
			const endMs = localBoundaryMs(endDate, rule.end, policy.timezone);
			if (endMs <= startMs) continue;
			raw.push({
				startMs,
				endMs,
				labels: rule.label !== undefined && rule.label.length > 0 ? [rule.label] : [],
			});
		}
	}
	return mergeQuietIntervals(raw);
}

function horizonBoundaryMs(
	nowMs: number,
	timezone: string,
	horizonDays = DEFAULT_HORIZON_DAYS,
): number {
	const horizonDate = localDate(nowMs, timezone).add({ days: horizonDays });
	return resolveLocalTime(horizonDate.toPlainDateTime(), timezone);
}

export function evaluateQuietHours(
	nowMs: number,
	policy: QuietHoursPolicy,
	options: QuietHoursEvaluationOptions = {},
): QuietHoursEvaluation {
	const urgentAllowed = policy.allowUrgent ?? true;
	const merged = expandQuietHoursIntervals(nowMs, policy, DEFAULT_HORIZON_DAYS);
	const horizonEnd = horizonBoundaryMs(nowMs, policy.timezone, DEFAULT_HORIZON_DAYS);

	for (const interval of merged) {
		if (nowMs >= interval.startMs && nowMs < interval.endMs) {
			const continuousQuiet = interval.endMs >= horizonEnd;
			const bypassedByUrgent = options.urgent === true && urgentAllowed;
			const nextBoundary = continuousQuiet ? null : interval.endMs;
			return {
				inside: !bypassedByUrgent,
				inQuietWindow: true,
				urgentAllowed,
				bypassedByUrgent,
				continuousQuiet,
				nextChangeAtMs: nextBoundary,
				nextWakeAtMs: bypassedByUrgent ? nowMs : nextBoundary,
				activeWindow: interval,
			};
		}
	}
	const upcoming = merged.find((interval) => interval.startMs > nowMs);
	return {
		inside: false,
		inQuietWindow: false,
		urgentAllowed,
		bypassedByUrgent: false,
		continuousQuiet: false,
		nextChangeAtMs: upcoming ? upcoming.startMs : null,
		nextWakeAtMs: nowMs,
		activeWindow: null,
	};
}

export function nextWakeBoundary(
	nowMs: number,
	policy: QuietHoursPolicy | null,
	calendarWindows: readonly BusyFocusWindow[] = [],
	calendarQuietKinds: readonly CalendarWindowKind[] = ["focus", "oof"],
	options: QuietHoursEvaluationOptions = {},
): WakeBoundaryEvaluation {
	const quietEval = policy ? evaluateQuietHours(nowMs, policy, options) : null;
	const quietBypassed = quietEval?.bypassedByUrgent ?? false;
	const quietIntervals =
		policy && !quietBypassed ? expandQuietHoursIntervals(nowMs, policy, DEFAULT_HORIZON_DAYS) : [];
	const horizonEnd = policy
		? horizonBoundaryMs(nowMs, policy.timezone, DEFAULT_HORIZON_DAYS)
		: null;
	const calIntervals: QuietInterval[] = mergeUnifiedBusySpans(
		calendarWindows,
		calendarQuietKinds,
	).map((span) => ({
		startMs: span.startMs,
		endMs: span.endMs,
		labels: span.titles,
	}));

	const insideQuietHours = quietEval?.inside ?? false;
	const insideCalendarWindow = calIntervals.some(
		(span) => nowMs >= span.startMs && nowMs < span.endMs,
	);
	const combined = mergeQuietIntervals([...quietIntervals, ...calIntervals]);

	for (const span of combined) {
		if (nowMs >= span.startMs && nowMs < span.endMs) {
			const continuousQuiet =
				(quietEval?.continuousQuiet ?? false) && horizonEnd !== null && span.endMs >= horizonEnd;
			const nextBoundary = continuousQuiet ? null : span.endMs;
			return {
				inside: true,
				insideQuietHours,
				insideCalendarWindow,
				bypassedByUrgent: quietBypassed,
				continuousQuiet,
				nextWakeAtMs: nextBoundary,
				nextChangeAtMs: nextBoundary,
			};
		}
	}
	const upcoming = combined.find((span) => span.startMs > nowMs);
	return {
		inside: false,
		insideQuietHours: false,
		insideCalendarWindow: false,
		bypassedByUrgent: quietBypassed,
		continuousQuiet: false,
		nextWakeAtMs: nowMs,
		nextChangeAtMs: upcoming ? upcoming.startMs : null,
	};
}
