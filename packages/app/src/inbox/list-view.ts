import type * as Html from "@effect/ui/html/Html";
import type { InboxTab, InboxUpdate } from "@hudson/protocol/ssp/inbox";
import { renderIcon } from "@hudson/ui";
import { clockLabel } from "@hudson/ui-logic/inbox";
import { HARNESSES } from "../agents/names.ts";
import { briefHref, EVERYWHERE } from "../brief/model.ts";
import { briefView, leadView } from "../brief/view.ts";
import { gapText } from "./coverage.ts";
import { inboxDetailView } from "./detail-view.ts";
import type { InboxViewData } from "./model.ts";
import { type Emit, historyButtons, iconButton, inboxRows } from "./rows.ts";

const TABS: readonly (readonly [InboxTab, string])[] = [
	["needs_you", "Needs you"],
	["in_progress", "In progress"],
	["closed", "Closed"],
];

const shortCount = (count: number) => (count > 99 ? "99+" : String(count));
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const filterCount = (data: InboxViewData) =>
	Object.values(data.filters).reduce(
		(sum, value) => sum + (Array.isArray(value) ? value.length : value === true ? 1 : 0),
		0,
	) + (data.order === null ? 0 : 1);

function updateRow<Msg>(h: Html.H<Msg>, update: InboxUpdate, nowMs: number, emit: Emit<Msg>) {
	return h.li
		.key(update.updateId)
		.attrs({ "data-slot": "inbox-update", "data-unread": update.unseen ? "true" : "false" })
		.children(
			h.span.attrs({ "data-slot": "inbox-dot", "aria-hidden": "true" }),
			h.div
				.attr("data-slot", "inbox-update-text")
				.children(
					h.strong.children(update.subject),
					update.consequence ? h.p.children(update.consequence) : null,
					h.small.children(
						[
							update.reason === "watch" ? "You asked to hear about this" : null,
							update.projectName ?? "Personal",
							update.occurredAt !== null
								? clockLabel(update.occurredAt, nowMs)
								: `Received ${clockLabel(update.receivedAt, nowMs)}`,
						]
							.filter(Boolean)
							.join(" \u00b7 "),
					),
				),
			update.itemId !== null
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => emit({ kind: "open", id: update.itemId ?? "" }))
						.children("Open")
				: null,
			update.muted
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () =>
							emit({ kind: "unmute", id: update.muted ?? "", value: update.scope ?? "" }),
						)
						.children("Unmute")
				: null,
			update.unseen
				? h.button
						.attrs({
							type: "button",
							"data-slot": "inbox-link",
							"aria-label": `Mark “${update.subject}” as read`,
						})
						.on("click", () =>
							emit({ kind: "read-update", id: update.updateId, index: update.revision }),
						)
						.children("Mark read")
				: null,
		);
}

function updatesView<Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) {
	const leading = data.leadingUpdate;
	if (leading === null && data.updates === null) return null;
	return h.section.attrs({ "data-slot": "inbox-updates", "aria-label": "Updates" }).children(
		data.updates === null && leading !== null
			? h.ul.children(updateRow(h, leading, data.nowMs, emit))
			: h.ul.children((data.updates ?? []).map((u) => updateRow(h, u, data.nowMs, emit))),
		data.unseenUpdates > 1 || data.updates !== null
			? h.button
					.attrs({
						type: "button",
						"data-slot": "inbox-link",
						"aria-expanded": data.updates === null ? "false" : "true",
					})
					.on("click", () => emit({ kind: "updates" }))
					.children(
						data.updates === null
							? `See all updates (${data.unseenUpdates - 1} more)`
							: "Show fewer updates",
					)
			: null,
	);
}

function contented<Msg>(h: Html.H<Msg>) {
	return h.svg
		.attrs({
			viewBox: "0 0 88 88",
			width: "88",
			height: "88",
			"data-slot": "inbox-unicorn",
			"aria-hidden": "true",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.8",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
		})
		.children(
			h.path.attr("d", "M8 74h72"),
			h.path.attr("d", "M20 74V58c0-5 4-9 9-9h16c7 0 12 5 12 11v14"),
			h.path.attr("d", "M57 62h13c3 0 5 2 5 5v7"),
			h.path.attr("d", "M68 62V52m6 14V54"),
			h.path.attr("d", "M30 49c-3-4-4-9-2-14l4-9c2-4 7-5 11-3l8 5c3 2 3 6 0 8l-9 4v9"),
			h.path.attr("d", "M33 24 30 17l7 4"),
			h.path.attrs({ d: "m40 21 8-13-1 15", "data-slot": "inbox-horn" }),
			h.path.attr("d", "M41 31c1 1 3 1 4 0"),
			h.path.attr("d", "M27 35c-5 1-8 5-7 10m5-19c-5 0-9 4-9 9"),
			h.path.attrs({ d: "M66 20v8m-4-4h8", "data-slot": "inbox-star" }),
		);
}

function quiet<Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) {
	const message = (title: string, detail: string, action?: { label: string; event: Msg }) =>
		h.div.attr("data-slot", "inbox-empty").children(
			h.h2.children(title),
			detail ? h.p.children(detail) : null,
			action
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => action.event)
						.children(action.label)
				: null,
		);
	if (data.status === "failed")
		return message("Couldn’t refresh your Inbox", "Nothing has been marked done.", {
			label: "Retry",
			event: emit({ kind: "retry" }),
		});
	if (filterCount(data) > 0)
		return message("Nothing matches", "", {
			label: "Clear filters",
			event: emit({ kind: "clear-filters" }),
		});
	if (data.tab === "in_progress")
		return message("Nothing is running", "Work you start appears here until it finishes.");
	if (data.tab === "closed")
		return message("Nothing has finished yet", "Answers and completed work are kept here.");
	const gap = gapText(data.coverage, data.nowMs);
	if (gap)
		return message("Nothing is waiting here", gap, {
			label: "Retry",
			event: emit({ kind: "retry" }),
		});
	if (data.unseenUpdates > 0) return message("No decisions are waiting", "");
	if (data.snoozed > 0 && data.nextSnoozeAt !== null)
		return message(
			"Nothing needs you right now",
			`${plural(data.snoozed, "request comes", "requests come")} back ${clockLabel(data.nextSnoozeAt, data.nowMs)}.`,
		);
	return h.div
		.attrs({
			"data-slot": "inbox-empty",
			"data-clear": "true",
			"data-celebrate": data.celebrate ? "true" : "false",
		})
		.children(
			contented(h),
			h.h2.children("You’re all caught up!"),
			h.p.children("Updates will appear here."),
			data.counts.inProgress > 0
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => emit({ kind: "tab", value: "in_progress" }))
						.children(`${data.counts.inProgress} still working`)
				: null,
		);
}

function completed<Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) {
	if (data.tab !== "needs_you" || data.counts.closed === 0) return null;
	const open = data.completed !== null;
	return h.section.attr("data-slot", "inbox-completed").children(
		h.button
			.attrs({
				type: "button",
				"data-slot": "inbox-disclosure",
				"aria-expanded": open ? "true" : "false",
			})
			.on("click", () => emit({ kind: "completed" }))
			.children(
				renderIcon(h, open ? "chevron-down" : "chevron-right", { size: 14 }),
				open ? "Hide completed work" : "Show completed work",
			),
		data.completed !== null ? inboxRows(h, data.completed, data, emit, "Completed work") : null,
	);
}

function filtersPanel<Msg>(h: Html.H<Msg>, data: InboxViewData, emit: Emit<Msg>) {
	const choice = (name: string, value: string, label: string, on: boolean) =>
		h.label.key(`${name}:${value}`).children(
			h.input
				.attr("type", "checkbox")
				.checked(on)
				.on("change", () => emit({ kind: "filter", id: name, value })),
			label,
		);
	const projects = (data.coverage?.sources ?? []).filter((s) => s.sourceId.startsWith("proj_"));
	const selected: readonly string[] = data.filters.projects ?? [];
	const harnesses = data.filters.harnesses ?? [];
	const levels: readonly number[] = data.filters.levels ?? [];
	return h.div
		.attrs({ "data-slot": "inbox-filters", role: "group", "aria-label": "Filter and sort" })
		.children(
			h.fieldset.children(h.legend.children("Project"), [
				...projects.map((p) =>
					choice("projects", p.sourceId, p.label, selected.includes(p.sourceId)),
				),
				choice("projects", "personal", "Personal", selected.includes("personal")),
			]),
			h.fieldset.children(
				h.legend.children("Agent"),
				Object.entries(HARNESSES).map(([id, label]) =>
					choice(
						"harnesses",
						id,
						label,
						harnesses.some((chosen) => chosen === id),
					),
				),
			),
			h.fieldset.children(
				h.legend.children("Priority"),
				(
					[
						[4, "Urgent"],
						[3, "High"],
						[2, "Normal"],
						[1, "Low"],
					] as const
				).map(([level, label]) => choice("levels", String(level), label, levels.includes(level))),
			),
			h.fieldset.children(
				h.legend.children("Show"),
				choice("unseen", "true", "Not read yet", data.filters.unseen === true),
				choice("snoozed", "true", `Snoozed (${data.snoozed})`, data.filters.snoozed === true),
			),
			h.label.children(
				"Order",
				h.select
					.attr("aria-label", "Order")
					.value(data.order ?? "ranked")
					.on("change", ({ value }) => emit({ kind: "order", value }))
					.children(
						(
							[
								["ranked", "What matters first"],
								["newest", "Newest"],
								["oldest", "Oldest"],
							] as const
						).map(([value, label]) =>
							h.option
								.attrs({
									value,
								})
								.children(label),
						),
					),
			),
			h.button
				.attrs({ type: "button", "data-slot": "inbox-link" })
				.on("click", () => emit({ kind: "clear-filters" }))
				.children("Clear filters"),
		);
}

export function InboxScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: InboxViewData;
		readonly hydrated: boolean;
		readonly emit: Emit<Msg>;
		readonly onNavigate: (href: string) => Msg;
	},
) {
	const { data, emit } = options;
	const announcer = h.p
		.attrs({ role: "status", "aria-live": "polite", "data-slot": "inbox-announcer" })
		.children(data.announcement);
	if (options.hydrated && data.detail !== null)
		return h.section
			.attrs({ "data-slot": "inbox-screen", "data-view": "detail" })
			.children(inboxDetailView(h, { data, detail: data.detail, emit }), announcer);
	if (options.hydrated && data.brief !== null)
		return h.section
			.attrs({ "data-slot": "inbox-screen", "data-view": "brief" })
			.children(briefView(h, data, data.brief, emit), announcer);
	const active = filterCount(data);
	const loading = !options.hydrated || (data.status === "loading" && data.shown.length === 0);
	const countOf = (tab: InboxTab) =>
		tab === "needs_you" ? data.counts.needsYou : tab === "in_progress" ? data.counts.inProgress : 0;
	const gap = gapText(data.coverage, data.nowMs);
	return h.section
		.attrs({
			"data-slot": "inbox-screen",
			"data-view": "list",
			"data-inbox-status": loading ? "loading" : data.status,
		})
		.children(
			h.header.attr("data-slot", "inbox-header").children(
				historyButtons(h, data, emit),
				h.h1.children("Inbox"),
				h.button
					.attrs({
						type: "button",
						"data-slot": "inbox-changed-link",
					})
					.on("click", () =>
						emit({ kind: "brief", id: "go", value: briefHref({ scope: EVERYWHERE }) }),
					)
					.children("What changed?"),
				data.urgent !== null
					? h.div.attrs({ "data-slot": "inbox-arrival", role: "status" }).children(
							h.span.children(data.urgent.ask),
							h.button
								.attrs({ type: "button", "data-slot": "inbox-link" })
								.on("click", () => emit({ kind: "open", id: data.urgent?.itemId ?? "" }))
								.children("Open"),
							h.button
								.attrs({ type: "button", "data-slot": "inbox-link" })
								.on("click", () => emit({ kind: "show-waiting" }))
								.children("Show in list"),
						)
					: data.waiting > 0
						? h.button
								.attrs({ type: "button", "data-slot": "inbox-waiting" })
								.on("click", () => emit({ kind: "show-waiting" }))
								.children(`${data.waiting} new \u00b7 Show`)
						: null,
				h.div.attr("data-slot", "inbox-header-actions").children(
					h.button
						.attrs({ type: "button", "data-slot": "inbox-pill-button" })
						.on("click", () => options.onNavigate("/new"))
						.children(renderIcon(h, "compose", { size: 15 }), h.span.children("New thread")),
					iconButton(h, {
						icon: "sliders",
						label: "Filter and sort",
						round: true,
						expanded: data.filtersOpen,
						onPress: emit({ kind: "filters" }),
					}),
				),
			),
			data.filtersOpen ? filtersPanel(h, data, emit) : null,
			h.div.attrs({ role: "tablist", "aria-label": "Inbox", "data-slot": "inbox-tabs" }).children(
				TABS.map(([tab, label]) =>
					h.button
						.key(tab)
						.attrs({
							type: "button",
							role: "tab",
							id: `inbox-tab-${tab}`,
							"aria-selected": data.tab === tab ? "true" : "false",
							"aria-controls": "inbox-panel",
							tabindex: data.tab === tab ? "0" : "-1",
							"data-slot": "inbox-tab",
						})
						.on("click", () => emit({ kind: "tab", value: tab }))
						.children(
							label,
							countOf(tab) > 0
								? h.span
										.attrs({
											"data-slot": "inbox-tab-count",
											"aria-label": `${countOf(tab)} items`,
										})
										.children(shortCount(countOf(tab)))
								: null,
						),
				),
				active > 0
					? h.button
							.attrs({ type: "button", "data-slot": "inbox-active-filters" })
							.on("click", () => emit({ kind: "clear-filters" }))
							.children(`${plural(active, "filter", "filters")} on \u00b7 Clear`)
					: null,
			),
			h.div
				.attrs({
					id: "inbox-panel",
					role: "tabpanel",
					"aria-labelledby": `inbox-tab-${data.tab}`,
					"data-slot": "inbox-panel",
				})
				.children(
					loading
						? h.p
								.attr("data-slot", "inbox-loading")
								.children("Checking your projects and conversations…")
						: [
								leadView(h, data, emit),
								updatesView(h, data, emit),
								data.shown.length > 0 && gap
									? h.p.attr("data-slot", "inbox-coverage").children(
											`${gap} `,
											h.button
												.attrs({ type: "button", "data-slot": "inbox-link" })
												.on("click", () => emit({ kind: "retry" }))
												.children("Retry"),
										)
									: null,
								data.shown.length > 0
									? inboxRows(
											h,
											data.shown,
											data,
											emit,
											TABS.find(([t]) => t === data.tab)?.[1] ?? "",
										)
									: quiet(h, data, emit),
								data.more
									? h.button
											.attrs({ type: "button", "data-slot": "inbox-disclosure" })
											.on("click", () => emit({ kind: "more-rows" }))
											.children("Show more")
									: null,
								completed(h, data, emit),
							],
				),
			announcer,
		);
}
