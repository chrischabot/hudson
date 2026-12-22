import type * as Html from "@effect/ui/html/Html";
import type { WorkingDocument } from "@hudson/protocol/ssp/document";
import { Badge, Button } from "@hudson/ui";
import type { Emit } from "../inbox/rows.ts";

const MILESTONE_KINDS = [
	"feature",
	"bug",
	"investigation",
	"triage",
	"benchmark",
	"cleanup",
] as const;

type MilestoneKind = (typeof MILESTONE_KINDS)[number];

const MILESTONE_STATES = ["planned", "completed", "abandoned"] as const;

type MilestoneState = (typeof MILESTONE_STATES)[number];

type WorkingDocumentStage = "draft" | "ready" | "approved" | "implemented";

interface PlanMilestone {
	readonly id: string;
	readonly title: string;
	readonly kind: MilestoneKind;
	readonly state: MilestoneState;
}

const cap = (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1);

const MILESTONE_LINE_RE = /^\s*(?:[-*]\s+\[[ xX]\]|(?:milestone|\[[ xX]\]):?\s+)/iu;

export function deriveMilestonesFromDocument(doc: WorkingDocument): readonly PlanMilestone[] {
	return doc.blocks
		.filter((block) => MILESTONE_LINE_RE.test(block.text))
		.map((block, idx) => {
			const clean = block.text
				.replace(/^\s*(?:[-*]\s+\[[ xX]\]\s*|milestone:\s*|[#>*\-\d.\s]+)/iu, "")
				.trim();
			const lower = clean.toLowerCase();
			const kind: MilestoneKind = lower.includes("bug")
				? "bug"
				: lower.includes("bench")
					? "benchmark"
					: lower.includes("triage")
						? "triage"
						: lower.includes("investig")
							? "investigation"
							: lower.includes("clean")
								? "cleanup"
								: "feature";
			const state: MilestoneState = /\[x\]|\bdone\b|\bcompleted\b/i.test(block.text)
				? "completed"
				: /abandoned|wontfix|dropped/i.test(clean)
					? "abandoned"
					: "planned";
			return {
				id: block.blockId || `milestone-${idx + 1}`,
				title: clean.slice(0, 72) || `Milestone ${idx + 1}`,
				kind,
				state,
			};
		});
}

export function deriveWorkingDocumentStage(
	doc: WorkingDocument,
	milestones: readonly PlanMilestone[],
): WorkingDocumentStage {
	if (doc.blocks.length === 0) return "draft";
	if (milestones.length > 0 && milestones.every((m) => m.state === "completed")) {
		return "implemented";
	}
	const hasPendingEdits = doc.passages.some((p) => p.edits.some((e) => e.state === "open"));
	if (!doc.changed && !hasPendingEdits && milestones.some((m) => m.state === "completed")) {
		return "approved";
	}
	if (!hasPendingEdits) return "ready";
	return "draft";
}

export function canBuildWorkingDocument(
	stage: WorkingDocumentStage,
	doc: WorkingDocument,
): boolean {
	return !doc.changed && (stage === "ready" || stage === "approved");
}

export function MilestoneEditor<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly milestones: readonly PlanMilestone[];
		readonly emit: Emit<Msg>;
		readonly onTransition?:
			| ((id: string, kind: MilestoneKind, state: MilestoneState) => Msg)
			| undefined;
		readonly onAdd?: ((kind: MilestoneKind) => Msg) | undefined;
	},
) {
	// invariant(02-desktop-ui-§5): milestones support 6 kinds x 3 states and NEVER expose a delete action
	return h.section.attrs({ "data-slot": "milestone-editor", "aria-label": "Milestones" }).children(
		h.div
			.style({ display: "flex", alignItems: "center", justifyContent: "space-between" })
			.children(
				h.h2.children("Milestones"),
				Button(h, {
					variant: "ghost",
					size: "sm",
					icon: "plus",
					onPress:
						props.onAdd?.("feature") ??
						props.emit({ kind: "document", id: "milestone-add", value: "feature" }),
					children: "Add milestone",
				}),
			),
		props.milestones.length === 0
			? h.p.attrs({ "data-slot": "milestone-empty" }).children("No milestones recorded yet.")
			: h.ul.attrs({ "data-slot": "milestone-list" }).children(
					props.milestones.map((m) =>
						h.li
							.key(m.id)
							.attrs({
								"data-slot": "milestone-row",
								"data-milestone-id": m.id,
								"data-milestone-kind": m.kind,
								"data-milestone-state": m.state,
							})
							.style({ display: "flex", alignItems: "center", gap: "8px" })
							.children(
								h.span.attrs({ "data-slot": "milestone-title" }).children(m.title),
								h.select
									.attrs({
										"data-slot": "milestone-kind-select",
										"aria-label": `Kind for ${m.title}`,
									})
									.value(m.kind)
									.on(
										"change",
										({ value }) =>
											props.onTransition?.(m.id, value as MilestoneKind, m.state) ??
											props.emit({
												kind: "document",
												id: "milestone-kind",
												value: `${m.id}:${value}`,
											}),
									)
									.children(
										MILESTONE_KINDS.map((k) =>
											h.option
												.key(k)
												.attrs({ value: k, ...(m.kind === k ? { selected: "" } : {}) })
												.children(cap(k)),
										),
									),
								h.div
									.attrs({ "data-slot": "milestone-state-group", role: "group" })
									.style({ display: "inline-flex", gap: "4px" })
									.children(
										MILESTONE_STATES.map((s) =>
											h.button
												.key(s)
												.attrs({
													type: "button",
													"data-slot": "milestone-state-btn",
													"data-state": s,
													"data-active": String(m.state === s),
												})
												.on(
													"click",
													() =>
														props.onTransition?.(m.id, m.kind, s) ??
														props.emit({
															kind: "document",
															id: "milestone-state",
															value: `${m.id}:${s}`,
														}),
												)
												.children(cap(s)),
										),
									),
							),
					),
				),
	);
}

export function WorkingDocumentStageBadge<Msg>(h: Html.H<Msg>, stage: WorkingDocumentStage) {
	return Badge(h, {
		variant: stage === "implemented" ? "default" : stage === "approved" ? "secondary" : "outline",
		children: stage,
	}).attrs({ "data-slot": "working-document-stage", "data-stage": stage });
}
