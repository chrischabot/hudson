import type * as Html from "@effect/ui/html/Html";
import { Badge, Button, renderIcon } from "@hudson/ui";
import { type DailyBriefHousekeeping, DailyBriefScreenView } from "./brief/view.ts";
import type { InboxEvent, InboxViewData } from "./inbox/model.ts";
import { type OrphanDraftEntry, type OrphanDraftKind, OrphanDraftsView } from "./orphan-drafts.ts";

export interface DailyEntry {
	readonly id: string;
	readonly threadId?: string | undefined;
	readonly title: string;
	readonly summary: string;
	readonly timeLabel: string;
	readonly category: "brief" | "run" | "commit" | "milestone";
}

export function DailyGutter<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly entries: readonly DailyEntry[];
		readonly selectedId?: string | undefined;
		readonly onSelect?: ((entry: DailyEntry) => Msg) | undefined;
	},
) {
	return h.aside
		.attrs({ "data-slot": "daily-gutter", "aria-label": "Daily timeline" })
		.style({
			display: "grid",
			gap: "6px",
			alignContent: "start",
			paddingRight: "10px",
			borderRight: "1px solid var(--mc-line, #e5e5e7)",
			minWidth: "150px",
		})
		.children(
			h.div
				.style({ fontSize: "11px", fontWeight: "600", color: "var(--mc-muted, #6c7078)" })
				.children("Timeline"),
			...props.entries.map((entry) =>
				h.button
					.key(entry.id)
					.attrs({
						type: "button",
						"data-slot": "daily-gutter-item",
						"data-category": entry.category,
						"data-selected": String(props.selectedId === entry.id),
					})
					.style({
						display: "flex",
						alignItems: "center",
						gap: "6px",
						padding: "4px 6px",
						borderRadius: "4px",
						border: "none",
						textAlign: "left",
						fontSize: "11px",
						cursor: "pointer",
						background:
							props.selectedId === entry.id
								? "var(--mc-hover, rgba(36, 88, 198, 0.08))"
								: "transparent",
					})
					.on("click", () => props.onSelect?.(entry))
					.children(
						h.span.attrs({ "data-slot": "daily-gutter-dot" }).style({
							width: "6px",
							height: "6px",
							borderRadius: "50%",
							background:
								entry.category === "milestone"
									? "#0f8a5f"
									: entry.category === "commit"
										? "#2458c6"
										: "#6c7078",
						}),
						h.span
							.style({ flex: "1", overflow: "hidden", textOverflow: "ellipsis" })
							.children(entry.title),
						h.span.style({ color: "var(--mc-muted, #6c7078)" }).children(entry.timeLabel),
					),
			),
		);
}

export function DailyView<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly dateLabel: string;
		readonly entries: readonly DailyEntry[];
		readonly drafts: readonly OrphanDraftEntry[];
		readonly selectedEntryId?: string | undefined;
		readonly activeDraftKind?: OrphanDraftKind | "all" | undefined;
		readonly onSelectEntry?: ((entry: DailyEntry) => Msg) | undefined;
		readonly onOpenAnalytics?: Msg | undefined;
		readonly onFilterDraftKind?: ((kind: OrphanDraftKind | "all") => Msg) | undefined;
		readonly onRestoreDraft?: ((draft: OrphanDraftEntry) => Msg) | undefined;
		readonly onDiscardDraft?: ((draftId: string) => Msg) | undefined;
	},
) {
	return h.section
		.attrs({ "data-slot": "daily-view", "aria-label": "Daily Brief" })
		.style({ display: "grid", gap: "14px", padding: "16px" })
		.children(
			h.header
				.attrs({ "data-slot": "daily-header" })
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "10px",
				})
				.children(
					h.div
						.style({ display: "inline-flex", alignItems: "center", gap: "8px" })
						.children(
							renderIcon(h, "calendar", { size: 16 }),
							h.h2
								.style({ margin: "0", fontSize: "16px", fontWeight: "600" })
								.children("Daily Brief"),
							Badge(h, { variant: "outline", children: props.dateLabel }),
						),
					props.onOpenAnalytics !== undefined
						? Button(h, {
								variant: "outline",
								size: "sm",
								icon: "activity",
								onPress: props.onOpenAnalytics,
								children: "Analytics",
							})
						: null,
				),
			h.div
				.attrs({ "data-slot": "daily-layout" })
				.style({ display: "grid", gridTemplateColumns: "180px minmax(0, 1fr)", gap: "14px" })
				.children(
					DailyGutter(h, {
						entries: props.entries,
						selectedId: props.selectedEntryId,
						onSelect: props.onSelectEntry,
					}),
					h.div
						.attrs({ "data-slot": "daily-feed" })
						.style({ display: "grid", gap: "8px", alignContent: "start" })
						.children(
							props.entries.length === 0
								? h.p
										.attrs({ "data-slot": "daily-empty" })
										.style({ margin: "0", fontSize: "13px", color: "var(--mc-muted, #6c7078)" })
										.children("No completed activity recorded yet today.")
								: props.entries.map((entry) =>
										h.article
											.key(entry.id)
											.attrs({
												"data-slot": "daily-entry",
												"data-entry-id": entry.id,
												"data-category": entry.category,
											})
											.style({
												padding: "10px",
												borderRadius: "8px",
												border: "1px solid var(--mc-line, #e5e5e7)",
												background: "var(--mc-surface, #ffffff)",
												display: "grid",
												gap: "4px",
											})
											.children(
												h.div
													.style({
														display: "flex",
														justifyContent: "space-between",
														alignItems: "center",
													})
													.children(
														h.strong.style({ fontSize: "13px" }).children(entry.title),
														h.span
															.style({ fontSize: "11px", color: "var(--mc-muted, #6c7078)" })
															.children(entry.timeLabel),
													),
												h.p
													.style({
														margin: "0",
														fontSize: "12px",
														color: "var(--mc-muted, #6c7078)",
													})
													.children(entry.summary),
											),
									),
						),
				),
			OrphanDraftsView(h, {
				drafts: props.drafts,
				activeKind: props.activeDraftKind,
				onFilterKind: props.onFilterDraftKind,
				onRestore: props.onRestoreDraft,
				onDiscard: props.onDiscardDraft,
			}),
		);
}

export interface DailyWorkspaceSlice {
	readonly nowMs: number;
	readonly directoryOrder: readonly string[];
	readonly directory: {
		readonly threads: ReadonlyMap<
			string,
			{
				readonly threadId: string;
				readonly title: string;
				readonly running: boolean;
				readonly updatedAtMs: number;
			}
		>;
	};
	readonly threads: Readonly<
		Record<
			string,
			| {
					readonly title: string;
					readonly composerDraft?: string | undefined;
					readonly composerQueuedInputs: readonly {
						readonly requestId: string;
						readonly text: string;
					}[];
			  }
			| undefined
		>
	>;
	readonly inbox: {
		readonly document?: {
			readonly document?: { readonly changed: boolean; readonly blocks: readonly unknown[] } | null;
		} | null;
	};
}

export function collectDailyEntries(data: DailyWorkspaceSlice): readonly DailyEntry[] {
	const out: DailyEntry[] = [];
	for (const id of data.directoryOrder.slice(0, 12)) {
		const row = data.directory.threads.get(id);
		if (!row) continue;
		out.push({
			id: row.threadId,
			threadId: row.threadId,
			title: row.title || "Untitled thread",
			summary: row.running ? "Active run in progress" : "Recorded workspace activity",
			timeLabel:
				row.updatedAtMs > 0
					? `${Math.max(0, Math.round((data.nowMs - row.updatedAtMs) / 60000))}m`
					: "Now",
			category: row.running ? "run" : "brief",
		});
	}
	return out;
}

export function collectOrphanDrafts(data: DailyWorkspaceSlice): readonly OrphanDraftEntry[] {
	const out: OrphanDraftEntry[] = [];
	for (const [id, thread] of Object.entries(data.threads)) {
		if (!thread) continue;
		const draft = thread.composerDraft?.trim() ?? "";
		if (draft.length > 0) {
			out.push({
				id: `draft:${id}`,
				kind: "draft",
				title: thread.title || "Thread draft",
				preview: draft.slice(0, 120),
				threadId: id,
				updatedAtMs: data.nowMs,
			});
		}
		for (const q of thread.composerQueuedInputs) {
			out.push({
				id: `msg:${id}:${q.requestId}`,
				kind: "message",
				title: thread.title || "Queued message",
				preview: q.text.slice(0, 120),
				threadId: id,
				updatedAtMs: data.nowMs,
			});
		}
	}
	const doc = data.inbox.document?.document;
	if (doc?.changed) {
		out.push({
			id: "plan:working-doc",
			kind: "plan",
			title: "Unsaved working document",
			preview: `${doc.blocks.length} plan blocks`,
			updatedAtMs: data.nowMs,
		});
	}
	return out;
}

export function renderTodayOverlay<Msg>(
	h: Html.H<Msg>,
	data: DailyWorkspaceSlice & {
		readonly inboxData?: InboxViewData | undefined;
		readonly onInbox?: ((event: InboxEvent) => Msg) | undefined;
		readonly housekeeping?: DailyBriefHousekeeping | undefined;
	},
	onNavigate: (href: string) => Msg,
) {
	const daily = DailyView(h, {
		dateLabel: "Today",
		entries: collectDailyEntries(data),
		drafts: collectOrphanDrafts(data),
		onSelectEntry: (e) =>
			onNavigate(e.threadId ? `/t/${encodeURIComponent(e.threadId)}` : "/today"),
		onOpenAnalytics: onNavigate("/settings/usage"),
		onRestoreDraft: (d) =>
			onNavigate(d.threadId ? `/t/${encodeURIComponent(d.threadId)}` : "/today"),
	});
	if (data.inboxData?.brief != null && data.onInbox !== undefined) {
		return h.div.attr("data-slot", "today-brief-and-daily").children(
			DailyBriefScreenView(h, {
				data: data.inboxData,
				brief: data.inboxData.brief,
				emit: data.onInbox,
				...(data.housekeeping ? { housekeeping: data.housekeeping } : {}),
			}),
			daily,
		);
	}
	return daily;
}
