import type * as Html from "@effect/ui/html/Html";
import { renderIcon } from "@hudson/ui";
import {
	canPromoteMemoryEntry,
	canRevertMemoryEntry,
	countMemoryInspectorSections,
	filterMemoryEntries,
	type MemoryDreamReportView,
	type MemoryInspectorEntry,
	type MemoryInspectorFilter,
	type MemoryInspectorSourceSpan,
	type MemoryInspectorState,
	type MemoryProposalCard,
	visibleProposalCards,
} from "@hudson/ui-logic/memory";

export type MemoryInspectorCommand =
	| { readonly kind: "setFilter"; readonly filter: MemoryInspectorFilter }
	| { readonly kind: "setSearch"; readonly search: string }
	| { readonly kind: "selectEntry"; readonly entryId: string | null }
	| { readonly kind: "toggleDreamDrawer"; readonly open: boolean }
	| { readonly kind: "promote"; readonly entryId: string; readonly scope: string }
	| { readonly kind: "keepNote"; readonly entryId: string; readonly scope: string }
	| { readonly kind: "revert"; readonly entryId: string; readonly scope: string }
	| { readonly kind: "dismissProposal"; readonly entryId: string }
	| { readonly kind: "openCitation"; readonly span: MemoryInspectorSourceSpan }
	| { readonly kind: "clearHistory"; readonly scope: string };

export type MemoryInspectorEmit<Msg> = (command: MemoryInspectorCommand) => Msg;

export interface MemoryInspectorViewProps<Msg> {
	readonly state: MemoryInspectorState;
	readonly emit: MemoryInspectorEmit<Msg>;
}

const FILTERS: readonly { readonly id: MemoryInspectorFilter; readonly label: string }[] = [
	{ id: "all", label: "All" },
	{ id: "directive", label: "Directives" },
	{ id: "note", label: "Notes" },
	{ id: "pending", label: "Needs you" },
	{ id: "retired", label: "Retired" },
];

function formatTime(ms: number): string {
	return ms > 0 ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "—";
}

function citationButtons<Msg>(
	h: Html.H<Msg>,
	spans: readonly MemoryInspectorSourceSpan[],
	emit: MemoryInspectorEmit<Msg>,
) {
	if (!spans.length) return null;
	return h.div
		.attrs({ "data-slot": "memory-citations", role: "group", "aria-label": "Source citations" })
		.children(
			spans.slice(0, 6).map((span) =>
				h.button
					.key(`${span.sourceHome}:${span.threadId}:${span.entrySeq}`)
					.attrs({
						type: "button",
						"data-slot": "memory-citation-link",
						"data-thread-id": span.threadId,
						"data-entry-seq": String(span.entrySeq),
					})
					.on("click", () => emit({ kind: "openCitation", span }))
					.children(`${span.threadId}#${span.entrySeq}`),
			),
		);
}

function dreamReportDrawer<Msg>(
	h: Html.H<Msg>,
	report: MemoryDreamReportView | null,
	open: boolean,
) {
	if (!open) return null;
	return h.section
		.attrs({ "data-slot": "memory-dream-drawer", "aria-label": "Dream report" })
		.children(
			report
				? [
						h.header
							.attr("data-slot", "memory-dream-header")
							.children(
								h.strong.children(`Dream pass ${report.passId}`),
								h.small.children(`Completed ${formatTime(report.finishedAtMs)}`),
							),
						h.p.attr("data-slot", "memory-dream-summary").children(report.summary),
						h.dl
							.attr("data-slot", "memory-dream-metrics")
							.children(
								h.dt.children("Threads"),
								h.dd.children(String(report.processedThreads)),
								h.dt.children("Notes"),
								h.dd.children(String(report.writtenNotes)),
								h.dt.children("Dropped"),
								h.dd.children(String(report.droppedItems)),
								h.dt.children("Waiting"),
								h.dd.children(String(report.waitingProposals)),
							),
						report.halfLabels.length
							? h.ul
									.attr("data-slot", "memory-dream-halves")
									.children(report.halfLabels.map((label) => h.li.key(label).children(label)))
							: null,
					]
				: [h.p.attr("data-slot", "memory-dream-empty").children("No dream pass recorded yet.")],
		);
}

function proposalCard<Msg>(
	h: Html.H<Msg>,
	card: MemoryProposalCard,
	emit: MemoryInspectorEmit<Msg>,
) {
	return h.li
		.key(card.entryId)
		.attrs({
			"data-slot": "memory-proposal-card",
			"data-proposal-id": card.entryId,
			"data-standing": card.standing,
		})
		.children(
			h.div
				.attr("data-slot", "memory-proposal-head")
				.children(
					h.span
						.attr("data-slot", "memory-proposal-badge")
						.children(card.standing === "reverted" ? "Reverted" : "Needs you"),
					h.strong.children(card.subject),
					h.code.attr("data-slot", "memory-entry-id").children(card.entryId),
				),
			h.p.attr("data-slot", "memory-proposal-preview").children(card.preview),
			citationButtons(h, card.sourceSpans, emit),
			h.div.attr("data-slot", "memory-proposal-actions").children(
				h.button
					.attrs({ type: "button", "data-action": "approve-directive" })
					.on("click", () => emit({ kind: "promote", entryId: card.entryId, scope: card.scope }))
					.children(renderIcon(h, "check", { size: 13 }), "Approve as Directive"),
				h.button
					.attrs({ type: "button", "data-action": "keep-note" })
					.on("click", () => emit({ kind: "keepNote", entryId: card.entryId, scope: card.scope }))
					.children("Keep as Note"),
				h.button
					.attrs({ type: "button", "data-action": "dismiss-proposal" })
					.on("click", () => emit({ kind: "dismissProposal", entryId: card.entryId }))
					.children(renderIcon(h, "close", { size: 13 }), "Dismiss"),
			),
		);
}

function entryRow<Msg>(
	h: Html.H<Msg>,
	entry: MemoryInspectorEntry,
	selected: boolean,
	emit: MemoryInspectorEmit<Msg>,
) {
	const authorityLabel = entry.entryClass === "directive" ? "Directive" : "Note";
	return h.li
		.key(entry.id)
		.attrs({
			"data-slot": "memory-entry-row",
			"data-entry-id": entry.id,
			"data-authority-class": entry.entryClass,
			"data-author-kind": entry.authorKind,
			"data-standing": entry.standing,
			"data-selected": selected ? "true" : "false",
		})
		.children(
			h.div.attr("data-slot", "memory-entry-head").children(
				h.button
					.attrs({ type: "button", "data-slot": "memory-entry-select" })
					.on("click", () => emit({ kind: "selectEntry", entryId: selected ? null : entry.id }))
					.children(
						h.span.attr("data-slot", "memory-class-pill").children(authorityLabel),
						h.strong.children(entry.subject),
					),
				h.span.attr("data-slot", "memory-author-badge").children(entry.authorKind),
				h.span.attr("data-slot", "memory-standing-badge").children(entry.standing),
				h.small.children(`r${entry.revision}`),
			),
			h.p.attr("data-slot", "memory-entry-text").children(entry.text),
			entry.replacesId || entry.supersededById
				? h.small
						.attr("data-slot", "memory-lineage-note")
						.children(
							[
								entry.replacesId ? `Replaces ${entry.replacesId}` : null,
								entry.supersededById ? `Superseded by ${entry.supersededById}` : null,
							]
								.filter(Boolean)
								.join(" · "),
						)
				: null,
			citationButtons(h, entry.sourceSpans, emit),
			h.div.attr("data-slot", "memory-entry-actions").children(
				canPromoteMemoryEntry(entry)
					? h.button
							.attrs({ type: "button", "data-action": "promote-directive" })
							.on("click", () => emit({ kind: "promote", entryId: entry.id, scope: entry.scope }))
							.children("Promote to Directive")
					: null,
				canRevertMemoryEntry(entry)
					? h.button
							.attrs({ type: "button", "data-action": "revert-memory" })
							.on("click", () => emit({ kind: "revert", entryId: entry.id, scope: entry.scope }))
							.children(renderIcon(h, "refresh", { size: 13 }), "Revert")
					: null,
			),
		);
}

export function MemoryInspectorView<Msg>(h: Html.H<Msg>, props: MemoryInspectorViewProps<Msg>) {
	const { state, emit } = props;
	const counts = countMemoryInspectorSections(
		state.entries,
		state.proposals,
		state.nowMs,
		state.autonomous,
	);
	const proposals = visibleProposalCards(state.proposals, state.nowMs, state.autonomous);
	const entries = filterMemoryEntries(state.entries, state.filter, state.search);
	return h.section
		.attrs({ "data-slot": "memory-inspector", "aria-label": "Memory inspector" })
		.children(
			h.header.attr("data-slot", "memory-inspector-header").children(
				h.div.children(
					h.h1.children("Memory"),
					h.small.children(
						`${counts.directives} Directives · ${counts.notes} Notes · ${counts.pending} Needs you · ${counts.retired} Retired`,
					),
				),
				h.div.attr("data-slot", "memory-header-actions").children(
					h.button
						.attrs({
							type: "button",
							"data-action": "toggle-dream-drawer",
							"aria-expanded": state.dreamDrawerOpen ? "true" : "false",
						})
						.on("click", () => emit({ kind: "toggleDreamDrawer", open: !state.dreamDrawerOpen }))
						.children(
							renderIcon(h, state.dreamDrawerOpen ? "chevron-up" : "chevron-down", { size: 14 }),
							"Dream report",
						),
					h.button
						.attrs({ type: "button", "data-action": "clear-history" })
						.on("click", () => emit({ kind: "clearHistory", scope: state.scope }))
						.children(renderIcon(h, "warning", { size: 14 }), "Clear history"),
				),
			),
			dreamReportDrawer(h, state.dreamReport, state.dreamDrawerOpen),
			h.div.attr("data-slot", "memory-toolbar").children(
				h.div.attrs({ "data-slot": "memory-filter-tabs", role: "tablist" }).children(
					FILTERS.map((tab) =>
						h.button
							.key(tab.id)
							.attrs({
								type: "button",
								role: "tab",
								"aria-selected": state.filter === tab.id ? "true" : "false",
								"data-filter": tab.id,
							})
							.on("click", () => emit({ kind: "setFilter", filter: tab.id }))
							.children(tab.label),
					),
				),
				h.label.attr("data-slot", "memory-search").children(
					renderIcon(h, "search", { size: 14 }),
					h.input
						.attrs({
							type: "search",
							value: state.search,
							placeholder: "Filter directives and notes...",
							"aria-label": "Filter memory entries",
						})
						.on("input", (event) => emit({ kind: "setSearch", search: event.value })),
				),
			),
			proposals.length > 0
				? h.section
						.attrs({ "data-slot": "memory-proposals-section", "aria-label": "Needs your decision" })
						.children(
							h.h2.children(`Needs you (${proposals.length})`),
							h.ul.children(proposals.map((card) => proposalCard(h, card, emit))),
						)
				: null,
			entries.length > 0
				? h.ul
						.attr("data-slot", "memory-entries-list")
						.children(
							entries.map((entry) => entryRow(h, entry, state.selectedEntryId === entry.id, emit)),
						)
				: h.p
						.attr("data-slot", "memory-entries-empty")
						.children("No memory entries match this view."),
		);
}
