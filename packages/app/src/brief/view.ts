import type * as Html from "@effect/ui/html/Html";
import type { Development, RecapEntry } from "@hudson/protocol/ssp/inbox";
import { gapText } from "../inbox/coverage.ts";
import type { InboxViewData } from "../inbox/model.ts";
import { type Emit, historyButtons } from "../inbox/rows.ts";
import type { BriefViewExtras } from "./bar.ts";
import { developmentView, link } from "./entry.ts";
import { type BriefView, briefHref, EVERYWHERE, nobodyTried } from "./model.ts";
import { placeView } from "./place-view.ts";

let loadedBriefBar: typeof import("./bar.ts") | undefined;
let briefBarPending: Promise<unknown> | undefined;

function renderBriefBarExtras<Msg>(
	h: Html.H<Msg>,
	brief: BriefView,
	emit: Emit<Msg>,
	extras?: BriefViewExtras,
) {
	if (!extras) return null;
	if (!loadedBriefBar && !briefBarPending) {
		briefBarPending = import("./bar.ts").then((m) => {
			loadedBriefBar = m;
		});
	}
	return loadedBriefBar ? loadedBriefBar.briefBarExtras(h, brief, emit, extras) : null;
}

const at = (entry: RecapEntry) => entry.occurredAt ?? entry.receivedAt;
const inZone = (zone: string, ms: number, options: Intl.DateTimeFormatOptions) =>
	new Intl.DateTimeFormat(undefined, { timeZone: zone, ...options }).format(ms);

const BASIS: Readonly<Record<BriefView["basis"], string>> = {
	interval: "",
	since_last_read: "Since you last marked this as read.",
	first_use: "The last day, because you haven’t marked anything as read yet.",
};

function factRow<Msg>(h: Html.H<Msg>, entry: RecapEntry, zone: string, emit: Emit<Msg>) {
	const { itemId } = entry;
	return h.li
		.key(entry.entryId)
		.attr("data-slot", "inbox-recap-row")
		.children(
			h.time
				.attr("datetime", new Date(at(entry)).toISOString())
				.children(inZone(zone, at(entry), { hour: "numeric", minute: "2-digit" })),
			h.div.children(
				itemId === null
					? h.strong.children(entry.subject)
					: h.button
							.attrs({
								type: "button",
								"data-slot": "inbox-recap-open",
								"data-brief-id": entry.entryId,
							})
							.on("click", () => emit({ kind: "open", id: itemId }))
							.children(entry.subject),
				entry.outcome ? h.p.children(entry.outcome) : null,
				h.small.children(
					[
						entry.author,
						entry.projectName ?? "Personal",
						entry.occurredAt === null ? "Received then. The source gave no earlier time" : null,
						entry.late
							? `Arrived later, ${inZone(zone, entry.receivedAt, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
							: null,
					]
						.filter(Boolean)
						.join(" · "),
				),
			),
		);
}

function facts<Msg>(h: Html.H<Msg>, brief: BriefView, emit: Emit<Msg>) {
	if (brief.entries.length === 0) return null;
	const days = new Map<string, RecapEntry[]>();
	for (const entry of brief.entries) {
		const day = inZone(brief.zone, at(entry), { weekday: "long", day: "numeric", month: "long" });
		days.set(day, [...(days.get(day) ?? []), entry]);
	}
	return h.section
		.attrs({ "data-slot": "inbox-recap", "aria-label": "Finished" })
		.children(
			[...days].map(([day, entries]) =>
				h.div
					.key(day)
					.children(
						h.h2.children(day),
						h.ol.children(entries.map((entry) => factRow(h, entry, brief.zone, emit))),
					),
			),
		);
}

function projects<Msg>(h: Html.H<Msg>, brief: BriefView, nowMs: number, emit: Emit<Msg>) {
	const groups = new Map<string, Development[]>();
	for (const entry of brief.developments)
		groups.set(entry.scope, [...(groups.get(entry.scope) ?? []), entry]);
	return [...groups].map(([scope, entries]) => {
		const name = entries[0]?.projectName ?? "";
		return h.section
			.key(scope)
			.attrs({ "data-slot": "brief-project", "aria-label": name })
			.children(
				brief.address.scope === EVERYWHERE && groups.size > 0
					? h.h2.children(
							h.button
								.attrs({ type: "button", "data-brief-id": `project/${scope}` })
								.on("click", () =>
									emit({
										kind: "brief",
										id: "go",
										value: briefHref({ ...brief.address, scope, focus: null }),
									}),
								)
								.children(name),
						)
					: null,
				entries.map((entry) =>
					developmentView(h, entry, {
						emit,
						nowMs,
						since: brief.address.since,
						expanded: brief.expanded.includes(entry.developmentId),
					}),
				),
				nobodyTried(entries)
					? h.p.attr("data-slot", "brief-cohort").children("No person has tried this yet.")
					: null,
			);
	});
}

function overview<Msg>(h: Html.H<Msg>, brief: BriefView, data: InboxViewData, emit: Emit<Msg>) {
	const gap = gapText(data.coverage, data.nowMs);
	const quiet = brief.developments.length === 0 && brief.entries.length === 0;
	return [
		BASIS[brief.basis]
			? h.p.attr("data-slot", "brief-basis-note").children(BASIS[brief.basis])
			: null,
		gap ? h.p.attr("data-slot", "inbox-coverage").children(gap) : null,
		...projects(h, brief, data.nowMs, emit),
		quiet ? h.p.children("Nothing finished or changed in this time.") : null,
		facts(h, brief, emit),
		h.footer.children(
			brief.cursor === null
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => emit({ kind: "brief", id: "read" }))
						.children("Mark all this as read")
				: h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => emit({ kind: "brief", id: "more" }))
						.children("Show more"),
		),
	];
}

const STATUS: Readonly<Record<Exclude<BriefView["status"], "ready">, string>> = {
	loading: "Looking…",
	failed: "This couldn’t be loaded.",
	gone: "This is no longer available to you.",
};

function crumbs<Msg>(h: Html.H<Msg>, brief: BriefView, data: InboxViewData, emit: Emit<Msg>) {
	const { address, place } = brief;
	const everywhere = address.scope === EVERYWHERE;
	const name =
		place?.projectName ??
		data.coverage?.sources.find(({ sourceId }) => sourceId === address.scope)?.label ??
		"Project";
	const trail = [
		["Brief", { scope: EVERYWHERE, placeId: null }],
		...(everywhere ? [] : ([[name, { placeId: null }]] as const)),
		...(place?.above ?? []).map(({ path, placeId }) => [path.at(-1) ?? "", { placeId }] as const),
		...(place ? ([[place.path.at(-1) ?? "", {}]] as const) : []),
	] as const;
	return h.nav.attr("aria-label", "Where you are").children(
		trail.flatMap(([label, change], index) => [
			index === 0 ? null : h.span.attr("aria-hidden", "true").children("›"),
			index === trail.length - 1
				? h.span.key(`here-${label}`).attr("aria-current", "page").children(label)
				: h.button
						.key(`up-${index}`)
						.attrs({ type: "button", "data-slot": "inbox-crumb" })
						.on("click", () =>
							emit({
								kind: "brief",
								id: "go",
								value: briefHref({ ...address, focus: null, ...change }),
							}),
						)
						.children(label),
		]),
	);
}

export function briefView<Msg>(
	h: Html.H<Msg>,
	data: InboxViewData,
	brief: BriefView,
	emit: Emit<Msg>,
	extras?: BriefViewExtras,
) {
	const { address, place, status } = brief;
	const urgent = data.urgent ?? data.shown.find(({ priority }) => priority.level === 4) ?? null;
	const title = place?.path.at(-1) ?? (brief.label || "What changed");
	return [
		h.header.attrs({ "data-slot": "inbox-header", "data-detail": "true" }).children(
			historyButtons(h, data, emit),
			crumbs(h, brief, data, emit),
			renderBriefBarExtras(h, brief, emit, extras),
			urgent
				? h.div.attrs({ "data-slot": "inbox-arrival", role: "status" }).children(
						h.span.children(urgent.ask),
						h.button
							.attrs({ type: "button", "data-slot": "inbox-link" })
							.on("click", () => emit({ kind: "open", id: urgent.itemId }))
							.children("Open"),
					)
				: null,
		),
		h.article
			.key(briefHref({ ...address, focus: null }))
			.attrs({ "data-slot": "brief-page", "aria-label": place ? title : "What changed" })
			.children(
				h.div.attr("data-slot", "brief-title").children(
					h.h1.attrs({ tabindex: "-1", "data-brief-id": "title" }).children(title),
					address.placeId === null
						? h.input
								.attrs({ type: "date", "aria-label": "Show changes from" })
								.value(brief.date)
								.on("change", ({ value }) => emit({ kind: "brief", id: "since", value }))
						: null,
				),
				status === "ready" && place ? placeView(h, place, brief, data.nowMs, emit) : null,
				status === "ready" && !place ? overview(h, brief, data, emit) : null,
				status === "ready"
					? null
					: h.p.attr("role", "status").children(
							`${STATUS[status]} `,
							status === "failed"
								? h.button
										.attrs({ type: "button", "data-slot": "inbox-link" })
										.on("click", () => emit({ kind: "brief", id: "retry" }))
										.children("Try again")
								: null,
						),
			),
	];
}

// invariant(mission-control-17): the most consequential development shows in the Inbox even when nothing is asked. It has no badge and needs no answer.
export function leadView<Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) {
	const { developments, leading } = data;
	if (leading === null || data.tab !== "needs_you") return null;
	return h.section
		.attrs({ "data-slot": "brief-lead", "aria-label": `How ${leading.projectName} is going` })
		.children(
			h.h2.children(
				h.button
					.attrs({ type: "button" })
					.on("click", () =>
						emit({ kind: "brief", id: "go", value: briefHref({ scope: leading.scope }) }),
					)
					.children(leading.projectName),
			),
			developmentView(h, leading, {
				emit,
				nowMs: data.nowMs,
				expanded: false,
				onWhy: emit({
					kind: "brief",
					id: "go",
					value: briefHref({ scope: leading.scope, focus: leading.developmentId }),
				}),
			}),
			developments > 1
				? link(h, {
						id: "lead/more",
						onPress: emit({ kind: "brief", id: "go", value: briefHref({ scope: EVERYWHERE }) }),
						children: `${developments - 1} more to know`,
						quiet: true,
					})
				: null,
		);
}

export interface DailyBriefHousekeeping {
	readonly summary: string;
	readonly items: readonly string[];
}

export function DailyBriefScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: InboxViewData;
		readonly brief: BriefView;
		readonly emit: Emit<Msg>;
		readonly housekeeping?: DailyBriefHousekeeping | undefined;
	},
) {
	return h.section
		.attrs({ "data-slot": "daily-brief-screen", "aria-label": "Daily Brief" })
		.children(
			h.header
				.attr("data-slot", "daily-brief-header")
				.children(
					h.h1.children("Daily Brief"),
					options.housekeeping
						? h.aside
								.attrs({ "data-slot": "housekeeping-digest", "aria-label": "Housekeeping" })
								.children(
									h.strong.children("Housekeeping"),
									h.p.children(options.housekeeping.summary),
									options.housekeeping.items.length > 0
										? h.ul.children(
												options.housekeeping.items.map((item, idx) =>
													h.li.key(String(idx)).children(item),
												),
											)
										: null,
								)
						: null,
				),
			...briefView(h, options.data, options.brief, options.emit),
		);
}
