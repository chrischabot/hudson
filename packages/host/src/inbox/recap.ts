import type { InboxItem, RecapEntry } from "@hudson/protocol/ssp/inbox";
import { addDays, dayLabel, parseDate, startOfDay, weekdayStart, zoneCity } from "./calendar.ts";
import type { InboxSnapshot } from "./snapshot.ts";

type RecapSince =
	| { readonly date: string }
	| { readonly at: number }
	| { readonly weekday: number; readonly weeksAgo: number };

type RecapBounds =
	| { readonly sinceMs: number; readonly untilMs: number; readonly label: string }
	| "invalid";

export function recapBounds(
	input: {
		readonly since: RecapSince;
		readonly until?: { readonly date: string } | { readonly at: number } | undefined;
	},
	now: number,
	zone: string,
): RecapBounds {
	const { since, until } = input;
	const startDate =
		"date" in since
			? parseDate(since.date)
			: "weekday" in since
				? weekdayStart(now, zone, since.weekday, since.weeksAgo)
				: undefined;
	if ("date" in since && startDate === undefined) return "invalid";
	const sinceMs = "at" in since ? since.at : startDate ? startOfDay(startDate, zone) : 0;
	const endDate = until && "date" in until ? parseDate(until.date) : undefined;
	if (until && "date" in until && endDate === undefined) return "invalid";
	const untilMs = Math.min(
		now,
		until && "at" in until ? until.at : endDate ? startOfDay(addDays(endDate, 1), zone) : now,
	);
	if (sinceMs >= untilMs) return "invalid";
	return {
		sinceMs,
		untilMs,
		label: `Since ${dayLabel(sinceMs, zone)} · ${zoneCity(zone)}`,
	};
}

const KIND: Readonly<Partial<Record<InboxItem["kind"], RecapEntry["kind"]>>> = {
	decision: "decision",
	mission: "mission",
	review: "mission",
	work: "work",
};

// invariant(mission-control-14): an explicit interval is answered from when things happened and includes facts already read; only facts with no source-attested time fall back to when they were received, and they say so.
export function recapEntries(
	snapshot: InboxSnapshot,
	scope: string | undefined,
	sinceMs: number,
	untilMs: number,
	unread: boolean,
): readonly RecapEntry[] {
	const waiting = new Set(
		snapshot.updates.flatMap((u) => (unread && u.unseen ? [u.updateId] : [])),
	);
	const inScope = (candidate: string | null) => scope === undefined || candidate === scope;
	const settled = snapshot.entries.flatMap(({ item, draft }): RecapEntry[] =>
		(item.tab === "closed" || (item.kind === "review" && item.actor.kind !== "person")) &&
		inScope(item.scope)
			? [
					{
						entryId: item.itemId,
						kind: KIND[item.kind] ?? "answer",
						subject: item.kind === "decision" ? item.ask : item.subject,
						outcome:
							item.kind === "decision" || item.ask === item.disposition
								? (item.disposition ?? item.status)
								: `${item.disposition ?? item.status}. ${item.ask}`,
						occurredAt: item.updatedAt,
						receivedAt: item.updatedAt,
						late: false,
						scope: item.scope,
						projectName: item.projectName,
						author: item.actor.name,
						itemId: item.itemId,
						threadId: draft.threadId as RecapEntry["threadId"],
					},
				]
			: [],
	);
	const news = snapshot.updates.flatMap((update): RecapEntry[] =>
		inScope(update.scope) && update.reason !== "watch"
			? [
					{
						entryId: update.updateId,
						kind: "notice",
						subject: update.subject,
						outcome: update.consequence,
						occurredAt: update.occurredAt,
						receivedAt: update.receivedAt,
						late: update.occurredAt !== null && update.receivedAt - update.occurredAt > 3_600_000,
						scope: update.scope,
						projectName: update.projectName,
						author: update.source,
						itemId: update.itemId,
						threadId: update.threadId,
					},
				]
			: [],
	);
	const at = (entry: RecapEntry) => entry.occurredAt ?? entry.receivedAt;
	const missionFailures = new Set(settled.map((entry) => entry.itemId));
	return [
		...settled,
		...news.filter(
			(entry) =>
				!(entry.entryId.startsWith("mission-failed:") && missionFailures.has(entry.itemId)),
		),
	]
		.filter((entry) => at(entry) < untilMs && (at(entry) >= sinceMs || waiting.has(entry.entryId)))
		.sort((a, b) => at(a) - at(b) || (a.entryId < b.entryId ? -1 : 1));
}
