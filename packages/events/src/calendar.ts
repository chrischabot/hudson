import { NonNegativeInt } from "@hudson/protocol/ids";
import { args, openEnum, stored } from "@hudson/protocol/schema";
import * as calendar from "@js-temporal/polyfill";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

export { Intl as TemporalIntl, Temporal } from "@js-temporal/polyfill";
export { calendar };

export type TemporalModule = typeof calendar;
export type CalendarRuntimeMode = "eager" | "deferred";

const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));

const MAX_ZONE_CACHE_SIZE = 1024;
const canonicalZoneCache = new Map<string, string | null>();

export function resolveCanonicalIanaZone(zone: string): string | null {
	const cached = canonicalZoneCache.get(zone);
	if (cached !== undefined) return cached;
	let resolved: string | null = null;
	if (zone.length > 0 && !zone.startsWith("+") && !zone.startsWith("-")) {
		try {
			const tz = Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
			resolved = tz ? tz : null;
		} catch {
			resolved = null;
		}
	}
	if (canonicalZoneCache.size >= MAX_ZONE_CACHE_SIZE) {
		const oldest = canonicalZoneCache.keys().next().value;
		if (oldest !== undefined) canonicalZoneCache.delete(oldest);
	}
	canonicalZoneCache.set(zone, resolved);
	return resolved;
}

export function isValidIanaZone(zone: string): boolean {
	return resolveCanonicalIanaZone(zone) !== null;
}

export const IanaZoneSchema = NonEmptyText.pipe(Schema.check(Schema.makeFilter(isValidIanaZone)));

export const CALENDAR_PROVIDER_KINDS = [
	"google",
	"microsoft_graph",
	"apple_eventkit",
	"caldav",
	"local",
] as const;
export const CalendarProviderKindSchema = openEnum(CALENDAR_PROVIDER_KINDS);
export type CalendarProviderKind = Schema.Schema.Type<typeof CalendarProviderKindSchema>;

export const CALENDAR_EVENT_STATUSES = ["confirmed", "tentative", "cancelled"] as const;
export const CalendarEventStatusSchema = Schema.Literals(CALENDAR_EVENT_STATUSES);
export type CalendarEventStatus = Schema.Schema.Type<typeof CalendarEventStatusSchema>;

export const CALENDAR_SHOW_AS = [
	"free",
	"tentative",
	"busy",
	"oof",
	"focus",
	"working_elsewhere",
] as const;
export const CalendarShowAsSchema = Schema.Literals(CALENDAR_SHOW_AS);
export type CalendarShowAs = Schema.Schema.Type<typeof CalendarShowAsSchema>;

export const CALENDAR_WINDOW_KINDS = ["busy", "focus", "oof", "tentative"] as const;
export const CalendarWindowKindSchema = Schema.Literals(CALENDAR_WINDOW_KINDS);
export type CalendarWindowKind = Schema.Schema.Type<typeof CalendarWindowKindSchema>;

export const CALENDAR_SOURCE_COVERAGE_STATUSES = [
	"complete",
	"partial",
	"stale",
	"unavailable",
	"unauthorized",
] as const;
export const CalendarSourceCoverageStatusSchema = Schema.Literals(
	CALENDAR_SOURCE_COVERAGE_STATUSES,
);
export type CalendarSourceCoverageStatus = Schema.Schema.Type<
	typeof CalendarSourceCoverageStatusSchema
>;

export const CALENDAR_COVERAGE_SUMMARY_STATUSES = ["complete", "partial", "unavailable"] as const;
export const CalendarCoverageSummaryStatusSchema = Schema.Literals(
	CALENDAR_COVERAGE_SUMMARY_STATUSES,
);
export type CalendarCoverageSummaryStatus = Schema.Schema.Type<
	typeof CalendarCoverageSummaryStatusSchema
>;

export const CalendarEventSchema = stored({
	id: NonEmptyText,
	calendarId: NonEmptyText,
	sourceId: NonEmptyText,
	provider: CalendarProviderKindSchema,
	title: Schema.String,
	startMs: NonNegativeInt,
	endMs: NonNegativeInt,
	allDay: Schema.Boolean,
	status: CalendarEventStatusSchema,
	showAs: CalendarShowAsSchema,
	timezone: Schema.optionalKey(IanaZoneSchema),
	isFocus: Schema.optionalKey(Schema.Boolean),
	isPrivate: Schema.optionalKey(Schema.Boolean),
	location: Schema.optionalKey(Schema.String),
	organizer: Schema.optionalKey(Schema.String),
	attendeeCount: Schema.optionalKey(NonNegativeInt),
	recurringEventId: Schema.optionalKey(NonEmptyText),
	updatedAtMs: Schema.optionalKey(NonNegativeInt),
});
export type CalendarEvent = Schema.Schema.Type<typeof CalendarEventSchema>;

export const CalendarRangeSchema = args({
	startMs: NonNegativeInt,
	endMs: NonNegativeInt,
	timezone: Schema.optionalKey(IanaZoneSchema),
	calendarIds: Schema.optionalKey(Schema.Array(NonEmptyText)),
	includeCancelled: Schema.optionalKey(Schema.Boolean),
	includeAllDay: Schema.optionalKey(Schema.Boolean),
	includeTentative: Schema.optionalKey(Schema.Boolean),
});
export type CalendarRange = Schema.Schema.Type<typeof CalendarRangeSchema>;

export const CalendarSourceCoverageSchema = stored({
	sourceId: NonEmptyText,
	provider: CalendarProviderKindSchema,
	calendarId: NonEmptyText,
	status: CalendarSourceCoverageStatusSchema,
	coveredFromMs: Schema.NullOr(NonNegativeInt),
	coveredThroughMs: Schema.NullOr(NonNegativeInt),
	syncedAtMs: Schema.NullOr(NonNegativeInt),
	deltaCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
	deltaExpired: Schema.optionalKey(Schema.Boolean),
	reason: Schema.optionalKey(Schema.String),
	errorCode: Schema.optionalKey(Schema.String),
});
export type CalendarSourceCoverage = Schema.Schema.Type<typeof CalendarSourceCoverageSchema>;

export const CalendarCoverageSummarySchema = stored({
	status: CalendarCoverageSummaryStatusSchema,
	requestedStartMs: NonNegativeInt,
	requestedEndMs: NonNegativeInt,
	sources: Schema.Array(CalendarSourceCoverageSchema),
	missingSourceIds: Schema.Array(NonEmptyText),
	staleSourceIds: Schema.Array(NonEmptyText),
	degraded: Schema.Boolean,
});
export type CalendarCoverageSummary = Schema.Schema.Type<typeof CalendarCoverageSummarySchema>;

export const BusyFocusWindowSchema = stored({
	startMs: NonNegativeInt,
	endMs: NonNegativeInt,
	kind: CalendarWindowKindSchema,
	sourceIds: Schema.Array(NonEmptyText),
	eventIds: Schema.Array(NonEmptyText),
	titles: Schema.Array(Schema.String),
});
export type BusyFocusWindow = Schema.Schema.Type<typeof BusyFocusWindowSchema>;

export const CalendarReadResultSchema = stored({
	events: Schema.Array(CalendarEventSchema),
	coverage: CalendarCoverageSummarySchema,
	windows: Schema.Array(BusyFocusWindowSchema),
	observedAtMs: NonNegativeInt,
});
export type CalendarReadResult = Schema.Schema.Type<typeof CalendarReadResultSchema>;

export const CalendarErrorCodeSchema = Schema.Literals([
	"invalid_range",
	"invalid_timezone",
	"provider_unavailable",
	"delta_expired",
	"unauthorized",
	"aborted",
	"decode_failed",
]);
export type CalendarErrorCode = Schema.Schema.Type<typeof CalendarErrorCodeSchema>;

export class CalendarError extends Schema.TaggedError<CalendarError>()("CalendarError", {
	code: CalendarErrorCodeSchema,
	message: Schema.String,
	sourceId: Schema.optionalKey(Schema.String),
}) {}

export interface CalendarProviderSnapshot {
	readonly events: readonly CalendarEvent[];
	readonly removedEventIds?: readonly string[];
	readonly coveredFromMs: number | null;
	readonly coveredThroughMs: number | null;
	readonly syncedAtMs: number | null;
	readonly deltaCursor?: string | null;
	readonly deltaExpired?: boolean;
	readonly partialReason?: string;
}

export interface CalendarProviderClient {
	readonly fetchRange: (
		range: CalendarRange,
		cursor?: string | null,
	) => Effect.Effect<CalendarProviderSnapshot, CalendarError>;
}

export interface CalendarAdapterDescriptor {
	readonly sourceId: string;
	readonly provider: CalendarProviderKind;
	readonly calendarId: string;
	readonly mode: CalendarRuntimeMode;
	readonly loaded: boolean;
}

export interface CalendarProviderAdapter {
	readonly sourceId: string;
	readonly provider: CalendarProviderKind;
	readonly calendarId: string;
	readonly mode: CalendarRuntimeMode;
	readonly isLoaded: () => boolean;
	readonly fetchRange: (
		range: CalendarRange,
		cursor?: string | null,
	) => Effect.Effect<CalendarProviderSnapshot, CalendarError>;
}

export interface EagerCalendarAdapterConfig {
	readonly sourceId: string;
	readonly provider: CalendarProviderKind;
	readonly calendarId: string;
	readonly client: CalendarProviderClient;
}

export interface DeferredCalendarAdapterConfig {
	readonly sourceId: string;
	readonly provider: CalendarProviderKind;
	readonly calendarId: string;
	readonly load: () => Effect.Effect<CalendarProviderClient, CalendarError>;
}

export function makeEagerCalendarAdapter(
	config: EagerCalendarAdapterConfig,
): CalendarProviderAdapter {
	return {
		sourceId: config.sourceId,
		provider: config.provider,
		calendarId: config.calendarId,
		mode: "eager",
		isLoaded: () => true,
		fetchRange: (range, cursor) => config.client.fetchRange(range, cursor),
	};
}

interface DeferredInFlightLoad {
	readonly deferred: Deferred.Deferred<CalendarProviderClient, CalendarError>;
	fiber: Fiber.Fiber<void, never> | undefined;
	waiters: number;
}

export function makeDeferredCalendarAdapter(
	config: DeferredCalendarAdapterConfig,
): CalendarProviderAdapter {
	let loadedClient: CalendarProviderClient | undefined;
	let inFlight: DeferredInFlightLoad | undefined;

	const resolveClient = (): Effect.Effect<CalendarProviderClient, CalendarError> =>
		Effect.suspend(() => {
			if (loadedClient !== undefined) {
				return Effect.succeed(loadedClient);
			}
			return Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					if (loadedClient !== undefined) {
						return loadedClient;
					}
					let entry = inFlight;
					if (entry === undefined) {
						const deferred = Deferred.makeUnsafe<CalendarProviderClient, CalendarError>();
						const created: DeferredInFlightLoad = {
							deferred,
							fiber: undefined,
							waiters: 0,
						};
						inFlight = created;
						// invariant(E06): detach single-flight loader so interrupting one caller never cancels healthy followers
						created.fiber = yield* Effect.forkDetach(
							Effect.gen(function* () {
								const exit = yield* Effect.exit(Effect.suspend(() => config.load()));
								if (Exit.isSuccess(exit)) {
									loadedClient = exit.value;
									if (inFlight === created) {
										inFlight = undefined;
									}
									yield* Deferred.succeed(deferred, exit.value);
								} else {
									if (inFlight === created) {
										inFlight = undefined;
									}
									yield* Deferred.failCause(deferred, exit.cause);
								}
							}),
						);
						entry = created;
					}

					entry.waiters += 1;
					const awaited = yield* Effect.exit(restore(Deferred.await(entry.deferred)));
					entry.waiters -= 1;

					if (Exit.isFailure(awaited) && Cause.hasInterruptsOnly(awaited.cause)) {
						if (entry.waiters === 0 && inFlight === entry) {
							inFlight = undefined;
							if (entry.fiber !== undefined) {
								yield* Effect.forkDetach(Fiber.interrupt(entry.fiber));
							}
						}
						return yield* Effect.failCause(awaited.cause);
					}
					if (Exit.isSuccess(awaited)) {
						return awaited.value;
					}
					return yield* Effect.failCause(awaited.cause);
				}),
			);
		});

	return {
		sourceId: config.sourceId,
		provider: config.provider,
		calendarId: config.calendarId,
		mode: "deferred",
		isLoaded: () => loadedClient !== undefined,
		fetchRange: (range, cursor) =>
			resolveClient().pipe(Effect.flatMap((client) => client.fetchRange(range, cursor))),
	};
}

export interface ExtractBusyFocusOptions {
	readonly rangeStartMs?: number;
	readonly rangeEndMs?: number;
	readonly includeAllDay?: boolean;
	readonly includeTentative?: boolean;
	readonly mergeAdjacent?: boolean;
}

const WINDOW_KIND_PRECEDENCE: Readonly<Record<CalendarWindowKind, number>> = {
	oof: 4,
	focus: 3,
	busy: 2,
	tentative: 1,
};

function classifyEventWindow(
	event: CalendarEvent,
	includeAllDay: boolean,
	includeTentative: boolean,
): CalendarWindowKind | null {
	if (event.status === "cancelled") return null;
	if (event.showAs === "free") return null;
	if (event.endMs <= event.startMs) return null;
	if (event.allDay && !includeAllDay && event.showAs !== "oof") return null;
	if (event.showAs === "oof") return "oof";
	if (event.showAs === "focus" || event.isFocus === true) return "focus";
	if (event.showAs === "tentative" || event.status === "tentative") {
		return includeTentative ? "tentative" : null;
	}
	return "busy";
}

function compareStringCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): string[] {
	return [...new Set(values)].sort(compareStringCodeUnits);
}

export function extractBusyFocusWindows(
	events: readonly CalendarEvent[],
	options: ExtractBusyFocusOptions = {},
): BusyFocusWindow[] {
	const includeAllDay = options.includeAllDay ?? false;
	const includeTentative = options.includeTentative ?? false;
	const mergeAdjacent = options.mergeAdjacent ?? true;
	const byKind = new Map<CalendarWindowKind, BusyFocusWindow[]>();

	for (const event of events) {
		const kind = classifyEventWindow(event, includeAllDay, includeTentative);
		if (kind === null) continue;
		const startMs =
			options.rangeStartMs !== undefined
				? Math.max(event.startMs, options.rangeStartMs)
				: event.startMs;
		const endMs =
			options.rangeEndMs !== undefined ? Math.min(event.endMs, options.rangeEndMs) : event.endMs;
		if (endMs <= startMs) continue;
		const bucket = byKind.get(kind) ?? [];
		bucket.push({
			startMs,
			endMs,
			kind,
			sourceIds: [event.sourceId],
			eventIds: [event.id],
			titles: event.title.length > 0 ? [event.title] : [],
		});
		byKind.set(kind, bucket);
	}

	const merged: BusyFocusWindow[] = [];
	for (const bucket of byKind.values()) {
		bucket.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));
		const kindMerged: BusyFocusWindow[] = [];
		for (const item of bucket) {
			const prev = kindMerged[kindMerged.length - 1];
			const canMerge =
				prev !== undefined &&
				(mergeAdjacent ? item.startMs <= prev.endMs : item.startMs < prev.endMs);
			if (canMerge && prev !== undefined) {
				kindMerged[kindMerged.length - 1] = {
					startMs: prev.startMs,
					endMs: Math.max(prev.endMs, item.endMs),
					kind: prev.kind,
					sourceIds: uniqueSorted([...prev.sourceIds, ...item.sourceIds]),
					eventIds: uniqueSorted([...prev.eventIds, ...item.eventIds]),
					titles: uniqueSorted([...prev.titles, ...item.titles]),
				};
			} else {
				kindMerged.push(item);
			}
		}
		merged.push(...kindMerged);
	}

	merged.sort((a, b) =>
		a.startMs !== b.startMs
			? a.startMs - b.startMs
			: a.endMs !== b.endMs
				? a.endMs - b.endMs
				: WINDOW_KIND_PRECEDENCE[b.kind] - WINDOW_KIND_PRECEDENCE[a.kind],
	);
	return merged;
}

export function mergeUnifiedBusySpans(
	windows: readonly BusyFocusWindow[],
	allowedKinds: readonly CalendarWindowKind[] = ["oof", "focus", "busy"],
): BusyFocusWindow[] {
	const allowed = new Set<CalendarWindowKind>(allowedKinds);
	const filtered = windows
		.filter((w) => allowed.has(w.kind) && w.endMs > w.startMs)
		.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));
	const out: BusyFocusWindow[] = [];
	for (const item of filtered) {
		const prev = out[out.length - 1];
		if (prev !== undefined && item.startMs <= prev.endMs) {
			const dominantKind =
				WINDOW_KIND_PRECEDENCE[item.kind] > WINDOW_KIND_PRECEDENCE[prev.kind]
					? item.kind
					: prev.kind;
			out[out.length - 1] = {
				startMs: prev.startMs,
				endMs: Math.max(prev.endMs, item.endMs),
				kind: dominantKind,
				sourceIds: uniqueSorted([...prev.sourceIds, ...item.sourceIds]),
				eventIds: uniqueSorted([...prev.eventIds, ...item.eventIds]),
				titles: uniqueSorted([...prev.titles, ...item.titles]),
			};
		} else {
			out.push(item);
		}
	}
	return out;
}

export interface BusyFocusEvaluation {
	readonly active: boolean;
	readonly kind: CalendarWindowKind | null;
	readonly nextChangeAtMs: number | null;
	readonly activeWindows: readonly BusyFocusWindow[];
}

function dominantKindOf(windows: readonly BusyFocusWindow[]): CalendarWindowKind | null {
	let best: CalendarWindowKind | null = null;
	for (const w of windows) {
		if (best === null || WINDOW_KIND_PRECEDENCE[w.kind] > WINDOW_KIND_PRECEDENCE[best]) {
			best = w.kind;
		}
	}
	return best;
}

export function evaluateBusyFocusAt(
	windows: readonly BusyFocusWindow[],
	nowMs: number,
	allowedKinds: readonly CalendarWindowKind[] = ["oof", "focus", "busy"],
): BusyFocusEvaluation {
	const allowed = new Set<CalendarWindowKind>(allowedKinds);
	const matching = windows.filter((w) => allowed.has(w.kind) && w.endMs > w.startMs);
	const activeWindows = matching.filter((w) => nowMs >= w.startMs && nowMs < w.endMs);
	const currentKind = dominantKindOf(activeWindows);

	const boundarySet = new Set<number>();
	for (const w of matching) {
		if (w.startMs > nowMs) boundarySet.add(w.startMs);
		if (w.endMs > nowMs) boundarySet.add(w.endMs);
	}
	const boundaries = [...boundarySet].sort((a, b) => a - b);

	let nextChangeAtMs: number | null = null;
	for (const boundary of boundaries) {
		const kindAtBoundary = dominantKindOf(
			matching.filter((w) => boundary >= w.startMs && boundary < w.endMs),
		);
		if (kindAtBoundary !== currentKind) {
			nextChangeAtMs = boundary;
			break;
		}
	}

	return {
		active: currentKind !== null,
		kind: currentKind,
		nextChangeAtMs,
		activeWindows,
	};
}

export const DEFAULT_CALENDAR_STALE_AFTER_MS = 15 * 60_000;
export const DEFAULT_MAX_CACHED_RANGES_PER_SOURCE = 64;

export function summarizeCalendarCoverage(
	requestedStartMs: number,
	requestedEndMs: number,
	sources: readonly CalendarSourceCoverage[],
	nowMs: number,
	staleAfterMs = DEFAULT_CALENDAR_STALE_AFTER_MS,
): CalendarCoverageSummary {
	if (sources.length === 0) {
		return {
			status: "unavailable",
			requestedStartMs,
			requestedEndMs,
			sources: [],
			missingSourceIds: [],
			staleSourceIds: [],
			degraded: true,
		};
	}

	const normalizedSources: CalendarSourceCoverage[] = [];
	const missingSourceIds: string[] = [];
	const staleSourceIds: string[] = [];
	let availableCount = 0;
	let completeCount = 0;

	for (const source of sources) {
		let status = source.status;
		let reason = source.reason;

		const hasCoverageData =
			(source.coveredFromMs !== null && source.coveredThroughMs !== null) ||
			source.syncedAtMs !== null;
		const isStale =
			source.deltaExpired === true ||
			source.syncedAtMs === null ||
			nowMs - source.syncedAtMs > staleAfterMs;
		const coversRequested =
			source.coveredFromMs !== null &&
			source.coveredThroughMs !== null &&
			source.coveredFromMs <= requestedStartMs &&
			source.coveredThroughMs >= requestedEndMs;

		if (status === "complete") {
			if (isStale) {
				status = "stale";
				reason ??=
					source.deltaExpired === true
						? "delta cursor expired"
						: source.syncedAtMs === null
							? "calendar has never synced"
							: "calendar sync is stale";
			} else if (!coversRequested) {
				status = "partial";
				reason ??= "source coverage does not span requested range";
			}
		}

		if (status === "unavailable" || status === "unauthorized" || !hasCoverageData) {
			if (status === "stale") {
				staleSourceIds.push(source.sourceId);
			}
			missingSourceIds.push(source.sourceId);
		} else {
			availableCount += 1;
			if (status === "stale") {
				staleSourceIds.push(source.sourceId);
			} else if (status === "complete") {
				completeCount += 1;
			}
		}

		normalizedSources.push({
			...source,
			status,
			...(reason !== undefined ? { reason } : {}),
		});
	}

	const summaryStatus: CalendarCoverageSummaryStatus =
		availableCount === 0
			? "unavailable"
			: completeCount === normalizedSources.length
				? "complete"
				: "partial";

	return {
		status: summaryStatus,
		requestedStartMs,
		requestedEndMs,
		sources: normalizedSources,
		missingSourceIds: uniqueSorted(missingSourceIds),
		staleSourceIds: uniqueSorted(staleSourceIds),
		degraded: summaryStatus !== "complete",
	};
}

function validateCalendarRange(range: CalendarRange): Effect.Effect<CalendarRange, CalendarError> {
	return Effect.suspend(() => {
		if (!Number.isSafeInteger(range.startMs) || range.startMs < 0) {
			return Effect.fail(
				new CalendarError({
					code: "invalid_range",
					message: "Calendar range startMs must be a non-negative safe integer",
				}),
			);
		}
		if (!Number.isSafeInteger(range.endMs) || range.endMs <= range.startMs) {
			return Effect.fail(
				new CalendarError({
					code: "invalid_range",
					message: "Calendar range endMs must be strictly greater than startMs",
				}),
			);
		}
		if (range.timezone !== undefined && !isValidIanaZone(range.timezone)) {
			return Effect.fail(
				new CalendarError({
					code: "invalid_timezone",
					message: `Invalid IANA timezone: ${range.timezone}`,
				}),
			);
		}
		return Effect.succeed(range);
	});
}

interface CachedRangeSnapshot {
	readonly cursor: string | null;
	readonly eventsById: ReadonlyMap<string, CalendarEvent>;
	readonly coveredFromMs: number | null;
	readonly coveredThroughMs: number | null;
	readonly syncedAtMs: number | null;
	readonly partialReason?: string;
}

interface RegisteredAdapterEntry {
	readonly generation: number;
	readonly adapter: CalendarProviderAdapter;
}

function rangeCacheKey(range: CalendarRange): string {
	const canonicalZone =
		range.timezone !== undefined
			? (resolveCanonicalIanaZone(range.timezone) ?? range.timezone)
			: "";
	return JSON.stringify([
		range.startMs,
		range.endMs,
		canonicalZone,
		range.includeCancelled ?? false,
		range.includeAllDay ?? false,
		range.includeTentative ?? false,
	]);
}

function mergeDeltaSnapshot(
	previous: CachedRangeSnapshot | undefined,
	usedCursor: string | null,
	incoming: CalendarProviderSnapshot,
): CachedRangeSnapshot {
	const isDelta = previous !== undefined && usedCursor !== null;
	const eventsById = isDelta ? new Map(previous.eventsById) : new Map<string, CalendarEvent>();
	if (incoming.removedEventIds !== undefined) {
		for (const removedId of incoming.removedEventIds) {
			eventsById.delete(removedId);
		}
	}
	for (const event of incoming.events) {
		eventsById.set(event.id, event);
	}
	const nextCursor =
		incoming.deltaCursor !== undefined
			? incoming.deltaCursor
			: usedCursor !== null
				? usedCursor
				: null;
	const coveredFromMs = incoming.coveredFromMs ?? (isDelta ? previous.coveredFromMs : null);
	const coveredThroughMs =
		incoming.coveredThroughMs ?? (isDelta ? previous.coveredThroughMs : null);
	const syncedAtMs = incoming.syncedAtMs ?? (isDelta ? previous.syncedAtMs : null);
	const partialReason =
		incoming.partialReason !== undefined
			? incoming.partialReason
			: isDelta
				? previous.partialReason
				: undefined;
	return {
		cursor: nextCursor,
		eventsById,
		coveredFromMs,
		coveredThroughMs,
		syncedAtMs,
		...(partialReason !== undefined ? { partialReason } : {}),
	};
}

function extractCalendarFailure(
	cause: Cause.Cause<CalendarError>,
	sourceId: string,
): { readonly code: CalendarErrorCode; readonly message: string } | null {
	if (Cause.hasInterruptsOnly(cause)) {
		return null;
	}
	const squashed = Cause.squash(cause);
	if (squashed instanceof CalendarError) {
		return { code: squashed.code, message: squashed.message };
	}
	const message =
		squashed instanceof Error
			? squashed.message
			: typeof squashed === "string"
				? squashed
				: `Calendar adapter ${sourceId} failed unexpectedly`;
	return { code: "provider_unavailable", message };
}

function adapterCoverage(
	adapter: CalendarProviderAdapter,
	status: CalendarSourceCoverageStatus,
): CalendarSourceCoverage {
	return {
		sourceId: adapter.sourceId,
		provider: adapter.provider,
		calendarId: adapter.calendarId,
		status,
		coveredFromMs: null,
		coveredThroughMs: null,
		syncedAtMs: null,
	};
}

function registrationChanged(adapter: CalendarProviderAdapter): CalendarSourceCoverage {
	return {
		...adapterCoverage(adapter, "stale"),
		reason: "adapter registration changed while read was in flight",
	};
}

export interface CalendarServiceShape {
	readonly readRange: (range: CalendarRange) => Effect.Effect<CalendarReadResult, CalendarError>;
	readonly busyFocusWindows: (range: CalendarRange) => Effect.Effect<
		{
			readonly windows: readonly BusyFocusWindow[];
			readonly coverage: CalendarCoverageSummary;
		},
		CalendarError
	>;
	readonly coverage: (
		range: CalendarRange,
	) => Effect.Effect<CalendarCoverageSummary, CalendarError>;
	readonly registerAdapter: (adapter: CalendarProviderAdapter) => Effect.Effect<void>;
	readonly unregisterAdapter: (sourceId: string) => Effect.Effect<boolean>;
	readonly listAdapters: () => Effect.Effect<readonly CalendarAdapterDescriptor[]>;
}

export class CalendarService extends Context.Service<CalendarService, CalendarServiceShape>()(
	"@hudson/events/CalendarService",
) {}

export interface CalendarServiceOptions {
	readonly adapters?: readonly CalendarProviderAdapter[];
	readonly staleAfterMs?: number;
	readonly maxCachedRangesPerSource?: number;
}

export function makeCalendarService(
	clock: Clock.Clock,
	options: CalendarServiceOptions = {},
): Effect.Effect<CalendarServiceShape> {
	return Effect.gen(function* () {
		let nextGeneration = 1;
		const initial = new Map<string, RegisteredAdapterEntry>();
		for (const adapter of options.adapters ?? []) {
			initial.set(adapter.sourceId, { generation: nextGeneration++, adapter });
		}
		const adaptersRef = yield* Ref.make(initial);
		const cacheRef = yield* Ref.make(new Map<string, Map<string, CachedRangeSnapshot>>());
		const staleAfterMs = options.staleAfterMs ?? DEFAULT_CALENDAR_STALE_AFTER_MS;
		const maxCachedRangesPerSource = Math.max(
			1,
			Math.floor(options.maxCachedRangesPerSource ?? DEFAULT_MAX_CACHED_RANGES_PER_SOURCE),
		);

		const isCurrentRegistration = (entry: RegisteredAdapterEntry): Effect.Effect<boolean> =>
			Ref.get(adaptersRef).pipe(
				Effect.map((map) => {
					const live = map.get(entry.adapter.sourceId);
					return (
						live !== undefined &&
						live.generation === entry.generation &&
						live.adapter === entry.adapter
					);
				}),
			);

		const getCachedSnapshot = (
			sourceId: string,
			key: string,
		): Effect.Effect<CachedRangeSnapshot | undefined> =>
			Ref.modify(cacheRef, (outer) => {
				const inner = outer.get(sourceId);
				const found = inner?.get(key);
				if (inner === undefined || found === undefined) {
					return [undefined, outer];
				}
				const nextInner = new Map(inner);
				nextInner.delete(key);
				nextInner.set(key, found);
				const nextOuter = new Map(outer);
				nextOuter.set(sourceId, nextInner);
				return [found, nextOuter];
			});

		const setCachedSnapshot = (
			entry: RegisteredAdapterEntry,
			key: string,
			snapshot: CachedRangeSnapshot,
		): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				const stillCurrent = yield* isCurrentRegistration(entry);
				if (!stillCurrent) return false;
				const sourceId = entry.adapter.sourceId;
				yield* Ref.update(cacheRef, (outer) => {
					const nextOuter = new Map(outer);
					const inner = new Map(nextOuter.get(sourceId) ?? []);
					inner.delete(key);
					inner.set(key, snapshot);
					while (inner.size > maxCachedRangesPerSource) {
						const oldestKey = inner.keys().next().value;
						if (oldestKey === undefined) break;
						inner.delete(oldestKey);
					}
					nextOuter.set(sourceId, inner);
					return nextOuter;
				});
				return true;
			});

		const clearCachedRange = (entry: RegisteredAdapterEntry, key: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				const stillCurrent = yield* isCurrentRegistration(entry);
				if (!stillCurrent) return;
				const sourceId = entry.adapter.sourceId;
				yield* Ref.update(cacheRef, (outer) => {
					const existing = outer.get(sourceId);
					if (!existing?.has(key)) return outer;
					const nextOuter = new Map(outer);
					const inner = new Map(existing);
					inner.delete(key);
					if (inner.size === 0) {
						nextOuter.delete(sourceId);
					} else {
						nextOuter.set(sourceId, inner);
					}
					return nextOuter;
				});
			});

		const dropCachedSource = (sourceId: string): Effect.Effect<void> =>
			Ref.update(cacheRef, (outer) => {
				if (!outer.has(sourceId)) return outer;
				const nextOuter = new Map(outer);
				nextOuter.delete(sourceId);
				return nextOuter;
			});

		const invokeAdapterSafe = (
			adapter: CalendarProviderAdapter,
			range: CalendarRange,
			cursor: string | null,
		) => Effect.exit(Effect.suspend(() => adapter.fetchRange(range, cursor)));

		const readRange = (range: CalendarRange): Effect.Effect<CalendarReadResult, CalendarError> =>
			Effect.gen(function* () {
				const validRange = yield* validateCalendarRange(range);
				const nowMs = yield* clock.currentTimeMillis;
				const adapterMap = yield* Ref.get(adaptersRef);
				const requestedCalendars =
					validRange.calendarIds !== undefined ? new Set(validRange.calendarIds) : null;
				const selected = [...adapterMap.values()].filter(
					(entry) =>
						requestedCalendars === null || requestedCalendars.has(entry.adapter.calendarId),
				);

				const collectedEvents: CalendarEvent[] = [];
				const sourceCoverages: CalendarSourceCoverage[] = [];
				const rKey = rangeCacheKey(validRange);

				for (const entry of selected) {
					const { adapter } = entry;
					const cached = yield* getCachedSnapshot(adapter.sourceId, rKey);
					let usedCursor = cached?.cursor ?? null;
					let exit = yield* invokeAdapterSafe(adapter, validRange, usedCursor);

					const expiredOnDelta =
						usedCursor !== null &&
						((Exit.isSuccess(exit) && exit.value.deltaExpired === true) ||
							(Exit.isFailure(exit) &&
								extractCalendarFailure(exit.cause, adapter.sourceId)?.code === "delta_expired"));

					if (expiredOnDelta && (yield* isCurrentRegistration(entry))) {
						yield* clearCachedRange(entry, rKey);
						usedCursor = null;
						exit = yield* invokeAdapterSafe(adapter, validRange, null);
					}

					if (!(yield* isCurrentRegistration(entry))) {
						sourceCoverages.push(registrationChanged(adapter));
						continue;
					}

					if (Exit.isSuccess(exit)) {
						const snap = exit.value;
						if (snap.deltaExpired === true) {
							yield* clearCachedRange(entry, rKey);
							sourceCoverages.push({
								...adapterCoverage(adapter, "stale"),
								coveredFromMs: snap.coveredFromMs,
								coveredThroughMs: snap.coveredThroughMs,
								syncedAtMs: snap.syncedAtMs,
								deltaExpired: true,
								reason: snap.partialReason ?? "delta cursor expired",
								errorCode: "delta_expired",
							});
							continue;
						}

						const merged = mergeDeltaSnapshot(
							usedCursor !== null ? cached : undefined,
							usedCursor,
							snap,
						);
						const committed = yield* setCachedSnapshot(entry, rKey, merged);
						if (!committed) {
							sourceCoverages.push(registrationChanged(adapter));
							continue;
						}

						for (const event of merged.eventsById.values()) {
							if (!validRange.includeCancelled && event.status === "cancelled") continue;
							if (event.endMs <= validRange.startMs || event.startMs >= validRange.endMs) continue;
							collectedEvents.push(event);
						}

						const status: CalendarSourceCoverageStatus =
							merged.partialReason !== undefined ? "partial" : "complete";
						sourceCoverages.push({
							...adapterCoverage(adapter, status),
							coveredFromMs: merged.coveredFromMs,
							coveredThroughMs: merged.coveredThroughMs,
							syncedAtMs: merged.syncedAtMs,
							...(merged.cursor !== null ? { deltaCursor: merged.cursor } : {}),
							...(merged.partialReason !== undefined ? { reason: merged.partialReason } : {}),
						});
					} else {
						const failure = extractCalendarFailure(exit.cause, adapter.sourceId);
						if (failure === null) {
							return yield* Effect.failCause(exit.cause);
						}
						if (failure.code === "delta_expired") {
							yield* clearCachedRange(entry, rKey);
						}
						const status: CalendarSourceCoverageStatus =
							failure.code === "unauthorized"
								? "unauthorized"
								: failure.code === "delta_expired"
									? "stale"
									: "unavailable";
						sourceCoverages.push({
							...adapterCoverage(adapter, status),
							...(failure.code === "delta_expired" ? { deltaExpired: true } : {}),
							reason: failure.message,
							errorCode: failure.code,
						});
					}
				}

				if (requestedCalendars !== null) {
					const matchedCalendarIds = new Set(selected.map((entry) => entry.adapter.calendarId));
					for (const requestedId of requestedCalendars) {
						if (matchedCalendarIds.has(requestedId)) continue;
						sourceCoverages.push({
							sourceId: requestedId,
							provider: "local",
							calendarId: requestedId,
							status: "unavailable",
							coveredFromMs: null,
							coveredThroughMs: null,
							syncedAtMs: null,
							reason: `Requested calendar "${requestedId}" is not registered`,
							errorCode: "provider_unavailable",
						});
					}
				}

				collectedEvents.sort((a, b) =>
					a.startMs !== b.startMs
						? a.startMs - b.startMs
						: a.endMs !== b.endMs
							? a.endMs - b.endMs
							: compareStringCodeUnits(a.id, b.id),
				);

				const coverage = summarizeCalendarCoverage(
					validRange.startMs,
					validRange.endMs,
					sourceCoverages,
					nowMs,
					staleAfterMs,
				);
				const windows = extractBusyFocusWindows(collectedEvents, {
					rangeStartMs: validRange.startMs,
					rangeEndMs: validRange.endMs,
					...(validRange.includeAllDay !== undefined
						? { includeAllDay: validRange.includeAllDay }
						: {}),
					...(validRange.includeTentative !== undefined
						? { includeTentative: validRange.includeTentative }
						: {}),
				});

				return {
					events: collectedEvents,
					coverage,
					windows,
					observedAtMs: nowMs,
				};
			});

		return {
			readRange,
			busyFocusWindows: (range) =>
				readRange(range).pipe(
					Effect.map((result) => ({
						windows: result.windows,
						coverage: result.coverage,
					})),
				),
			coverage: (range) => readRange(range).pipe(Effect.map((result) => result.coverage)),
			registerAdapter: (adapter) =>
				Effect.gen(function* () {
					const generation = nextGeneration++;
					yield* Ref.update(adaptersRef, (prev) => {
						const nextMap = new Map(prev);
						nextMap.set(adapter.sourceId, { generation, adapter });
						return nextMap;
					});
					yield* dropCachedSource(adapter.sourceId);
				}),
			unregisterAdapter: (sourceId) =>
				Effect.gen(function* () {
					const removed = yield* Ref.modify(adaptersRef, (prev) => {
						if (!prev.has(sourceId)) return [false, prev];
						const nextMap = new Map(prev);
						nextMap.delete(sourceId);
						return [true, nextMap];
					});
					yield* dropCachedSource(sourceId);
					return removed;
				}),
			listAdapters: () =>
				Ref.get(adaptersRef).pipe(
					Effect.map((map) =>
						[...map.values()]
							.map(({ adapter }) => ({
								sourceId: adapter.sourceId,
								provider: adapter.provider,
								calendarId: adapter.calendarId,
								mode: adapter.mode,
								loaded: adapter.isLoaded(),
							}))
							.sort((a, b) => compareStringCodeUnits(a.sourceId, b.sourceId)),
					),
				),
		};
	});
}

export function makeCalendarServiceLayer(
	options: CalendarServiceOptions = {},
): Layer.Layer<CalendarService> {
	return Layer.effect(
		CalendarService,
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			return yield* makeCalendarService(clock, options);
		}),
	);
}

export const CalendarServiceLive: Layer.Layer<CalendarService> = makeCalendarServiceLayer();
