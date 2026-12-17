import type { CalendarEvent } from "@hudson/events/calendar";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HostMissions } from "./ssp/context.ts";

const HORIZON_MS = 24 * 3_600_000;
const REFRESH_MS = 5 * 60_000;
const MAX_PAGES = 16;
const SHOW_AS = new Set(["free", "tentative", "busy", "oof", "focus", "working_elsewhere"]);
const STATUS = new Set(["confirmed", "tentative", "cancelled"]);

const Page = Schema.Array(
	Schema.Struct({
		id: Schema.String,
		title: Schema.String,
		attributes: Schema.Record(
			Schema.String,
			Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
		),
	}),
);

const instant = (value: unknown) =>
	typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;

export const makeCalendarFeed = (deps: {
	readonly connectors: ExecutiveConnectors;
	readonly missionHome: Pick<HostMissions["home"], "events">;
}) => {
	const read = Effect.fn(function* (scope: string, from: number, to: number) {
		const records: (typeof Page.Type)[number][] = [];
		let after: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const reply = yield* deps.connectors.read(
				scope,
				{
					domain: "calendar",
					query: canonicalJson({ from, to }),
					limit: 16,
					...(after ? { after } : {}),
				},
				["owner"],
			);
			if (reply.state !== "ready") return undefined;
			records.push(...(yield* Schema.decodeUnknownEffect(Page)(reply.records)));
			after = typeof reply.next === "string" ? reply.next : undefined;
			if (!after) return records;
		}
		return records;
	});
	const lastRead = new Map<string, number>();
	return {
		sync: (scope: string) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				if (now - (lastRead.get(scope) ?? Number.NEGATIVE_INFINITY) < REFRESH_MS) return;
				lastRead.set(scope, now);
				const records = yield* read(scope, now, now + HORIZON_MS);
				if (!records) return;
				const events = records.flatMap((record): CalendarEvent[] => {
					const startMs = instant(record.attributes.start);
					const endMs = instant(record.attributes.end);
					if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0)
						return [];
					const showAs = String(record.attributes.showAs ?? "busy");
					const status = String(record.attributes.status ?? "confirmed");
					return [
						{
							id: record.id,
							calendarId: "connector",
							sourceId: "calendar",
							provider: "local",
							title: record.title.slice(0, 256),
							startMs,
							endMs,
							allDay: record.attributes.allDay === true,
							status: (STATUS.has(status) ? status : "confirmed") as CalendarEvent["status"],
							showAs: (SHOW_AS.has(showAs) ? showAs : "busy") as CalendarEvent["showAs"],
						},
					];
				});
				const { extractBusyFocusWindows } = yield* Effect.promise(
					() => import("@hudson/events/calendar"),
				);
				const windows = extractBusyFocusWindows(events, {
					rangeStartMs: now,
					rangeEndMs: now + HORIZON_MS,
					includeAllDay: true,
				})
					.slice(0, 256)
					.map((w) => ({
						startMs: w.startMs,
						endMs: w.endMs,
						kind: w.kind,
						titles: w.titles.slice(0, 16),
					}));
				yield* deps.missionHome.events(scope, "calendar_windows_set", { windows });
			}),
	};
};
