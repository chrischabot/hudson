import type * as Html from "@effect/ui/html/Html";
import { Badge, Button, renderIcon } from "@hudson/ui";

const ORPHAN_DRAFT_KINDS = [
	"draft",
	"message",
	"answer",
	"instructions",
	"scratchpad",
	"plan",
	"legacy",
] as const;

export type OrphanDraftKind = (typeof ORPHAN_DRAFT_KINDS)[number];

export interface OrphanDraftEntry {
	readonly id: string;
	readonly kind: OrphanDraftKind;
	readonly title: string;
	readonly preview: string;
	readonly projectName?: string | undefined;
	readonly threadId?: string | undefined;
	readonly updatedAtMs: number;
}

const KIND_LABELS: Readonly<Record<OrphanDraftKind, string>> = {
	draft: "Draft",
	message: "Message",
	answer: "Answer",
	instructions: "Instructions",
	scratchpad: "Scratchpad",
	plan: "Plan",
	legacy: "Archived draft",
};

export function OrphanDraftsView<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly drafts: readonly OrphanDraftEntry[];
		readonly activeKind?: OrphanDraftKind | "all" | undefined;
		readonly onFilterKind?: ((kind: OrphanDraftKind | "all") => Msg) | undefined;
		readonly onRestore?: ((draft: OrphanDraftEntry) => Msg) | undefined;
		readonly onDiscard?: ((draftId: string) => Msg) | undefined;
	},
) {
	const active = props.activeKind ?? "all";
	const filtered = active === "all" ? props.drafts : props.drafts.filter((d) => d.kind === active);
	const counts = new Map<OrphanDraftKind, number>();
	for (const d of props.drafts) counts.set(d.kind, (counts.get(d.kind) ?? 0) + 1);

	return h.section
		.attrs({ "data-slot": "orphan-drafts", "aria-label": "Unsent drafts" })
		.style({
			display: "grid",
			gap: "10px",
			padding: "12px",
			borderRadius: "8px",
			border: "1px solid var(--mc-line, #e5e5e7)",
			background: "var(--mc-surface, #ffffff)",
		})
		.children(
			h.div
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
				})
				.children(
					h.div
						.style({ display: "inline-flex", alignItems: "center", gap: "6px" })
						.children(
							renderIcon(h, "inbox", { size: 15 }),
							h.h3
								.style({ margin: "0", fontSize: "13px", fontWeight: "600" })
								.children("Unsent Drafts"),
							Badge(h, { variant: "secondary", children: String(props.drafts.length) }),
						),
					props.onFilterKind
						? h.div
								.attrs({ "data-slot": "orphan-draft-filters", role: "group" })
								.style({ display: "flex", flexWrap: "wrap", gap: "4px" })
								.children(
									h.button
										.key("all")
										.attrs({
											type: "button",
											"data-slot": "orphan-kind-chip",
											"data-kind": "all",
											"aria-pressed": `${active === "all"}`,
										})
										.on("click", () => props.onFilterKind?.("all"))
										.children(`All (${props.drafts.length})`),
									...ORPHAN_DRAFT_KINDS.map((kind) =>
										h.button
											.key(kind)
											.attrs({
												type: "button",
												"data-slot": "orphan-kind-chip",
												"data-kind": kind,
												"aria-pressed": `${active === kind}`,
											})
											.on("click", () => props.onFilterKind?.(kind))
											.children(`${KIND_LABELS[kind]} (${counts.get(kind) ?? 0})`),
									),
								)
						: null,
				),
			filtered.length === 0
				? h.p
						.attrs({ "data-slot": "orphan-drafts-empty" })
						.style({ margin: "0", fontSize: "12px", color: "var(--mc-muted, #6c7078)" })
						.children("No unsent drafts across the 7 draft buckets.")
				: h.ul
						.attrs({ "data-slot": "orphan-draft-list" })
						.style({ listStyle: "none", margin: "0", padding: "0", display: "grid", gap: "6px" })
						.children(
							filtered.map((draft) =>
								h.li
									.key(draft.id)
									.attrs({
										"data-slot": "orphan-draft-row",
										"data-draft-id": draft.id,
										"data-draft-kind": draft.kind,
									})
									.style({
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										gap: "8px",
										padding: "8px",
										borderRadius: "6px",
										border: "1px solid var(--mc-line, #e5e5e7)",
									})
									.children(
										h.div
											.style({ minWidth: "0", flex: "1", display: "grid", gap: "2px" })
											.children(
												h.div
													.style({ display: "inline-flex", alignItems: "center", gap: "6px" })
													.children(
														Badge(h, { variant: "outline", children: KIND_LABELS[draft.kind] }),
														h.strong.style({ fontSize: "12px" }).children(draft.title),
														draft.projectName
															? h.span
																	.style({ fontSize: "11px", color: "var(--mc-muted, #6c7078)" })
																	.children(draft.projectName)
															: null,
													),
												h.span
													.attrs({ "data-slot": "orphan-draft-preview" })
													.style({ fontSize: "12px", color: "var(--mc-muted, #6c7078)" })
													.children(draft.preview),
											),
										h.div.style({ display: "inline-flex", gap: "4px" }).children(
											props.onRestore
												? Button(h, {
														variant: "secondary",
														size: "sm",
														onPress: props.onRestore(draft),
														children: "Restore",
													})
												: null,
											props.onDiscard
												? Button(h, {
														variant: "ghost",
														size: "icon",
														icon: "trash",
														ariaLabel: `Discard ${draft.title}`,
														onPress: props.onDiscard(draft.id),
													})
												: null,
										),
									),
							),
						),
		);
}
