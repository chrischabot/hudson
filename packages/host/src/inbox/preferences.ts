import type {
	InboxPreferences,
	PreferenceDimension,
	PreferenceLevel,
} from "@hudson/protocol/ssp/inbox";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const OBSERVATION_TTL_MS = 30 * 86_400_000;
const PATTERN = 3;
const MAX_OBSERVATIONS = 32;
const LEVELS: readonly PreferenceLevel[] = ["less", "balanced", "more"];

const Level = Schema.Literals(["less", "balanced", "more"]);
const Entry = Schema.Struct({
	mode: Schema.Literals(["auto", "fixed", "paused"]),
	level: Level,
	prior: Schema.NullOr(Level),
	resetAt: Schema.Number,
	changedAt: Schema.Number,
	explanation: Schema.String,
	observations: Schema.Array(
		Schema.Struct({
			itemId: Schema.String,
			direction: Schema.Literals(["less", "more"]),
			category: Schema.String,
			at: Schema.Number,
		}),
	),
});
type Entry = typeof Entry.Type;
const PreferenceState = Schema.Struct({
	revision: Schema.Int,
	resetAt: Schema.Number,
	entries: Schema.Record(Schema.String, Entry),
});
type PreferenceState = typeof PreferenceState.Type;

const EMPTY: PreferenceState = { revision: 0, resetAt: 0, entries: {} };
const FRESH: Entry = {
	mode: "auto",
	level: "balanced",
	prior: null,
	resetAt: 0,
	changedAt: 0,
	explanation: "",
	observations: [],
};

export const decodePreferences = (raw: unknown): PreferenceState =>
	Option.getOrElse(Schema.decodeUnknownOption(PreferenceState)(raw), () => EMPTY);

const keyOf = (scope: string, dimension: PreferenceDimension) => `${dimension}@${scope}`;
const chain = (scope: string): readonly string[] => {
	const slash = scope.indexOf("/");
	return [
		scope,
		...(slash > 0 ? [scope.slice(0, slash)] : []),
		...(scope === "all" ? [] : ["all"]),
	];
};
const scopeLabel = (scope: string) =>
	scope === "all"
		? "All projects"
		: scope.includes("/")
			? "Similar decisions in this project"
			: scope.startsWith("project:")
				? "This project"
				: "Personal work";

function effective(state: PreferenceState, scope: string, dimension: PreferenceDimension) {
	const own = state.entries[keyOf(scope, dimension)] ?? FRESH;
	for (const candidate of chain(scope)) {
		const entry = state.entries[keyOf(candidate, dimension)];
		if (entry?.mode === "fixed")
			return {
				level: entry.level,
				mode: "fixed" as const,
				source: scopeLabel(candidate),
				explanation: "You chose this level.",
				canUndo: own.prior !== null,
			};
	}
	return {
		level: own.level,
		mode: own.mode,
		source: own.level === "balanced" && own.changedAt === 0 ? "Starting point" : scopeLabel(scope),
		explanation: own.explanation,
		canUndo: own.prior !== null,
	};
}

export const viewPreferences = (state: PreferenceState, scope: string): InboxPreferences => ({
	revision: state.revision,
	detail: effective(state, scope, "detail"),
	guidance: effective(state, scope, "guidance"),
});

interface PreferenceChange {
	readonly scope: string;
	readonly dimension: PreferenceDimension;
	readonly action: "fix" | "auto" | "observe" | "undo" | "resume" | "reset" | "reset_everywhere";
	readonly level?: PreferenceLevel | undefined;
	readonly direction?: "less" | "more" | undefined;
	readonly itemId?: string | undefined;
	readonly category?: string | undefined;
	readonly observedAt?: number | undefined;
}

const explain = (dimension: PreferenceDimension, direction: "less" | "more", category: string) =>
	dimension === "detail"
		? direction === "more"
			? `You opened ${category || "the supporting detail"} on three recent decisions, so it opens for you here.`
			: `You closed ${category || "the supporting detail"} on three recent decisions, so it starts closed.`
		: direction === "more"
			? "You asked for help choosing what to do next three times, so suggestions are shown."
			: "You set your own order three times, so suggestions are kept out of the way.";

// invariant(mission-control-08): three matching choices on different decisions move one step and then start counting again, so a change can always be walked back through Balanced on fresh evidence.
function learn(entry: Entry, change: PreferenceChange, at: number, now: number): Entry {
	if (entry.mode !== "auto" || !change.direction || !change.itemId) return entry;
	if (at <= entry.resetAt || at > now + 300_000) return entry;
	if (
		entry.observations.some((o) => o.itemId === change.itemId && o.direction === change.direction)
	)
		return entry;
	const observations = [
		...entry.observations.filter(
			(o) => o.itemId !== change.itemId && o.at > now - OBSERVATION_TTL_MS,
		),
		{
			itemId: change.itemId,
			direction: change.direction,
			category: change.category ?? "",
			at,
		},
	]
		.sort((a, b) => a.at - b.at)
		.slice(-MAX_OBSERVATIONS);
	const recent = observations.slice(-PATTERN);
	const settled =
		recent.length === PATTERN && recent.every((o) => o.direction === change.direction);
	const step = LEVELS.indexOf(entry.level) + (change.direction === "more" ? 1 : -1);
	const next = LEVELS[step];
	if (!settled || next === undefined) return { ...entry, observations };
	return {
		...entry,
		level: next,
		prior: entry.level,
		changedAt: now,
		explanation: explain(change.dimension, change.direction, change.category ?? ""),
		observations: [],
	};
}

export function changePreferences(
	state: PreferenceState,
	change: PreferenceChange,
	now: number,
): PreferenceState {
	if (change.action === "reset_everywhere")
		return {
			revision: state.revision + 1,
			resetAt: now,
			entries: Object.fromEntries(
				Object.entries(state.entries).filter(([key]) => !key.startsWith(`${change.dimension}@`)),
			),
		};
	const key = keyOf(change.scope, change.dimension);
	const entry: Entry = state.entries[key] ?? { ...FRESH, resetAt: state.resetAt };
	const next: Entry =
		change.action === "observe"
			? learn(entry, change, change.observedAt ?? now, now)
			: change.action === "fix"
				? {
						...entry,
						mode: "fixed",
						level: change.level ?? entry.level,
						prior: entry.level,
						changedAt: now,
						explanation: "You chose this level.",
					}
				: change.action === "auto" || change.action === "resume"
					? { ...entry, mode: "auto", changedAt: now, resetAt: now, observations: [] }
					: change.action === "undo"
						? {
								...entry,
								mode: "paused",
								level: entry.prior ?? entry.level,
								prior: null,
								changedAt: now,
								resetAt: now,
								explanation: "You undid the last change. Hudson stopped adjusting this.",
								observations: [],
							}
						: { ...FRESH, resetAt: now };
	if (next === entry) return state;
	return {
		...state,
		revision: state.revision + 1,
		entries: { ...state.entries, [key]: next },
	};
}
