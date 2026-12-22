import type * as Html from "@effect/ui/html/Html";
import { formatMinorUnits, PlanCardView, ReportCardView } from "@hudson/elements";
import type { ExecutiveRoomState } from "@hudson/protocol/decisions-executive";
import {
	Banner,
	Button,
	Card,
	Switch,
	Table,
	Textarea,
	UiComparisonCard,
	UiSplitBar,
	UiTimeSpanBar,
} from "@hudson/ui";
import { defaultSpaceRefreshPrompt, HUDSON_MIGRATION_PROMPT } from "@hudson/ui-logic";
import * as Schema from "effect/Schema";
import { TeamProposalCardWithPicker } from "../agents/view.ts";
import { memoryRowControls } from "../frontstage-view.ts";
import { renderB1Placeholder } from "./placeholder.ts";
import type {
	ProjectAndChiefViewData,
	ProjectReportData,
	WorkspaceViewCallbacks,
} from "./types.ts";

const WatchRecords = Schema.Array(
	Schema.Struct({
		id: Schema.String,
		title: Schema.String,
		evidence: Schema.String,
		attributes: Schema.Record(
			Schema.String,
			Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
		),
	}),
).check(Schema.isMaxLength(16));

function watchPresentation<Msg>(h: Html.H<Msg>, body: Readonly<Record<string, unknown>>) {
	const decoded = Schema.decodeUnknownOption(WatchRecords)(body.records);
	if (
		decoded._tag !== "Some" ||
		!decoded.value.length ||
		!["comparison", "itinerary", "budget"].includes(String(body.presentation))
	)
		return null;
	const rows = decoded.value;
	const legs = rows.flatMap((r) => {
		const start = Date.parse(String(r.attributes.departure ?? r.attributes.start ?? "")),
			end = Date.parse(String(r.attributes.arrival ?? r.attributes.end ?? ""));
		return Number.isFinite(start) && Number.isFinite(end) && end > start
			? [{ start, end, title: r.title }]
			: [];
	});
	const first = Math.min(...legs.map((l) => l.start)),
		last = Math.max(...legs.map((l) => l.end));
	const budget = typeof body.budgetMinor === "number" ? body.budgetMinor : undefined;
	const context = Schema.decodeUnknownOption(
		Schema.Array(Schema.Struct({ title: Schema.String, evidence: Schema.String })),
	)(body.context);
	return h.div.children(
		...(context._tag === "Some"
			? context.value.map((r) => h.p.children(`${r.title} · ${r.evidence}`))
			: []),
		UiComparisonCard(h, {
			options: rows.map((r) => ({
				label: r.id,
				title: r.title,
				highlights: Object.entries(r.attributes).map(([k, v]) => `${k} · ${v}`),
				terms: r.evidence,
			})),
		}),
		body.presentation === "itinerary" && legs.length
			? UiTimeSpanBar(h, {
					startLabel: new Date(first).toISOString(),
					endLabel: new Date(last).toISOString(),
					blocks: legs.map((l) => ({
						label: l.title,
						startPct: (100 * (l.start - first)) / (last - first),
						widthPct: (100 * (l.end - l.start)) / (last - first),
					})),
				})
			: null,
		body.presentation === "budget" && budget !== undefined
			? rows.map((r) => {
					const deposit = r.attributes.deposit;
					if (typeof deposit !== "number" || deposit < 0 || !Number.isSafeInteger(deposit))
						return null;
					const currency = String(r.attributes.currency ?? "");
					if (!/^[A-Z]{3}$/u.test(currency)) return null;
					return UiSplitBar(h, {
						caption: `${r.title} · ${formatMinorUnits(budget, currency)} budget`,
						segments: [
							{
								label: "Deposit",
								value: deposit,
								displayValue: formatMinorUnits(deposit, currency),
							},
							{
								label: "Remaining",
								value: Math.max(0, budget - deposit),
								displayValue: formatMinorUnits(budget - deposit, currency),
							},
						],
					});
				})
			: null,
	);
}

function approvalActionLines(action: unknown): readonly string[] {
	if (typeof action === "string") return [action];
	if (!action || typeof action !== "object") return [String(action ?? "")];
	return Object.entries(action as Record<string, unknown>).map(([k, v]) => {
		const label = k.replaceAll("_", " ").replace(/([a-z])([A-Z])/gu, "$1 $2");
		const val =
			typeof v === "string" || typeof v === "number" || typeof v === "boolean"
				? String(v)
				: Array.isArray(v)
					? v.map((item) => String(item)).join(", ")
					: "configured";
		return `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${val}`;
	});
}

function reportCards<Msg>(
	h: Html.H<Msg>,
	reports: readonly ProjectReportData[],
	onAccept?: (reportId: string) => Msg,
) {
	return reports.map((report) =>
		h.article
			.key(report.reportId)
			.attr("data-receipt-subject", report.reportId)
			.children(ReportCardView(h, { ...report, ...(onAccept ? { onAccept } : {}) })),
	);
}

export function executiveRoomView<Msg>(
	h: Html.H<Msg>,
	room?: ExecutiveRoomState,
	link?: { readonly id: string; readonly version: number },
	open?: (id: string) => Msg,
) {
	if (!room || (!link && !room.cards.length && !room.notices.length && !room.answered?.length))
		return null;
	const exact =
		link && room.cards.find((c) => c.id === link.id && c.version === link.version && !c.expired);
	return h.section.attr("aria-label", "Executive room").children(
		link && !exact
			? h.p
					.attr("role", "status")
					.children("This decision link is stale. Review the current decisions below.")
			: null,
		room.answered?.map((item) =>
			h.p
				.attr("data-answered-decision", item.id)
				.attr("data-version", String(item.version))
				.children(`${item.question} · Answered ${item.answer}`),
		),
		room.cards.map((c) =>
			c.deeper && open
				? h.button
						.key(c.id)
						.attrs({ type: "button", "data-slot": "room-question", "data-decision-id": c.id })
						.on("click", () => open(c.id))
						.children(
							h.strong.children(c.title ?? c.question),
							c.title ? h.span.children(c.question) : null,
						)
				: h.section
						.key(c.id)
						.attr("tabindex", "-1")
						.attr("data-linked-decision", exact === c ? "current" : "")
						.attr(
							"data-decision-view",
							JSON.stringify({ id: c.id, version: c.version, digest: c.digest }),
						)
						.children(
							h.h3.children(c.question),
							c.approval
								? h.section
										.attr("data-slot", "approval-receipt-card")
										.children(
											h.p
												.attr("data-slot", "approval-receipt-summary")
												.children(`Approval terms for ${c.approval.option}`),
											h.ul
												.attr("data-slot", "approval-receipt-terms")
												.children(
													approvalActionLines(c.approval.terms.action).map((line, idx) =>
														h.li.key(String(idx)).children(line),
													),
												),
											h.p
												.attr("data-slot", "approval-receipt-expiry")
												.children(`Expires ${new Date(c.approval.terms.expiresMs).toUTCString()}`),
											h.details
												.attr("data-slot", "approval-receipt-details")
												.children(
													h.summary.children("Technical receipt details"),
													h.p.children(
														`Effect ${c.approval.terms.effectKey} · thread ${c.approval.terms.thread} · generation ${c.approval.terms.generation}`,
													),
												),
										)
								: null,
							c.expired
								? h.p.children("Approval expired. Updated terms are required.")
								: c.options.map((o, i) =>
										h.button
											.attr("type", "button")
											.attr("data-room-option", o)
											.attr("data-option-index", String(i))
											.children(o),
									),
						),
		),
		room.notices.map((n) =>
			h.section
				.key(`notice-${n.id}`)
				.attr("data-receipt-subject", n.id)
				.attr("role", n.class === "alert" ? "alert" : "status")
				.children(
					h.h3.children(
						n.class === "alert"
							? "Alert"
							: n.class === "escalation"
								? "Mission escalation"
								: "Briefing",
					),
					...(Array.isArray(n.body.groups) && !n.body.presentation && !n.body.reason
						? n.body.groups.map((g) =>
								h.p.children(g && typeof g === "object" && "subject" in g ? String(g.subject) : ""),
							)
						: [
								h.p.children(String(n.body.summary ?? "")),
								...(Array.isArray(n.body.sections)
									? n.body.sections.flatMap((section) =>
											section && typeof section === "object"
												? [h.h4.children(String(section.source)), watchPresentation(h, section)]
												: [],
										)
									: [watchPresentation(h, n.body)]),
								n.body.reason ? h.p.children(String(n.body.reason)) : null,
								typeof n.body.evidence === "string"
									? h.p.children(`Evidence SHA-256 ${n.body.evidence}`)
									: null,
								n.class !== "escalation" && Array.isArray(n.body.options)
									? h.ul.children(n.body.options.map((o) => h.li.children(String(o))))
									: null,
								n.body.recommendation ? h.p.children(String(n.body.recommendation)) : null,
							]),
				),
		),
	);
}

export function ProjectAndChiefScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly mode: "project" | "chief";
		readonly data: ProjectAndChiefViewData;
		readonly shareTitle?: string;
		readonly shareText?: string;
		readonly hydrated: boolean;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
	},
) {
	if (!options.hydrated) {
		return renderB1Placeholder(
			h,
			options.mode,
			options.mode === "project" ? options.data.projectId : "chief",
		);
	}
	const space = options.data.space;
	const refreshPrompt =
		space !== undefined ? defaultSpaceRefreshPrompt({ title: space.title, slug: space.slug }) : "";

	return h.section
		.attrs({
			"data-slot": options.mode === "chief" ? "chief-screen" : "project-screen",
			"data-project-id": options.data.projectId,
		})
		.children(
			h.header.attr("data-slot", "staff-room-header").children(
				h.h1.children(options.mode === "chief" ? "Chief of staff" : options.data.projectName),
				options.data.goal ? h.p.children(options.data.goal) : null,
				options.mode === "chief" && options.shareText !== undefined
					? Banner(h, {
							tone: "info",
							title: options.shareTitle ?? "Shared capture",
							description: options.shareText,
						})
					: null,
			),
			options.data.plan !== undefined
				? PlanCardView(h, {
						planId: options.data.plan.planId,
						revision: options.data.plan.revision,
						title: options.data.plan.title,
						summary: options.data.plan.summary,
						steps: options.data.plan.steps,
						assumptions: options.data.plan.assumptions,
						feedback: options.data.plan.feedback,
						onApprove: (id, rev) => options.callbacks.onPlanDecision(id, rev, "approve"),
						onRequestChanges: (id, rev) =>
							options.callbacks.onPlanDecision(id, rev, "request_changes"),
						onReject: (id, rev) => options.callbacks.onPlanDecision(id, rev, "reject"),
					})
				: null,
			options.data.proposalCard !== undefined && options.callbacks.onProposalLaunch !== undefined
				? TeamProposalCardWithPicker(h, {
						proposal: options.data.proposalCard.card,
						...(options.data.proposalCard.activePicker !== undefined
							? { activePicker: options.data.proposalCard.activePicker }
							: {}),
						onPickAgent: (payload) =>
							options.callbacks.onProposalPick?.(payload) ?? options.callbacks.onNavigate("/chief"),
						onLaunch: options.callbacks.onProposalLaunch,
						onPickerEvent: (ev) =>
							options.callbacks.onProposalPickerEvent?.(ev) ??
							options.callbacks.onNavigate("/chief"),
					})
				: null,
			executiveRoomView(h, options.data.room, options.data.decisionLink),
			options.data.briefingError
				? h.p.attr("role", "status").children(options.data.briefingError)
				: null,
			options.data.reports.length > 0
				? h.div
						.attr("data-slot", "staff-reports")
						.children(
							reportCards(
								h,
								options.data.reports,
								options.data.roomBinding ? undefined : options.callbacks.onReportAccept,
							),
						)
				: null,
			Card(h, {
				title: options.mode === "chief" ? "Memory" : "Project memory",
				children: [
					options.data.memories.length === 0
						? h.p.children("No saved memories")
						: h.ul.attr("data-slot", "memory-list").children(
								options.data.memories.map((entry) =>
									h.li
										.key(entry.memoryId)
										.attrs({ "data-slot": "memory-entry", "data-memory-id": entry.memoryId })
										.children(
											h.span.children(entry.text),
											memoryRowControls(h, entry, options.data, options.callbacks, "secondary"),
										),
								),
							),
					h.details
						.attr("data-slot", "migration-help")
						.children(
							h.summary.children("Import existing memory"),
							h.pre.attr("data-slot", "hudson-migration-prompt").children(HUDSON_MIGRATION_PROMPT),
						),
				],
			}),
			space !== undefined
				? Card(h, {
						title: space.title,
						description: space.description,
						children: [
							Table(h, {
								caption: space.title,
								columns: space.columns,
								rows: space.rows,
							}),
							h.details.attr("data-slot", "space-sql-disclosure").children(
								h.summary.children("Inspect backing data (SQL)"),
								Textarea(h, {
									value: space.sqlQuery,
									rows: 3,
									ariaLabel: "Space SQL query",
									onUpdate: options.callbacks.onSpaceSqlChange,
								}),
								Button(h, {
									variant: "secondary",
									size: "sm",
									onPress: options.callbacks.onSpaceRefresh(space.slug, refreshPrompt),
									children: "Refresh space",
								}),
							),
						],
					}).attr("data-slot", "interactive-page")
				: null,
			Card(h, {
				title: "Events",
				children:
					options.data.events.length === 0
						? h.p.children("No events configured")
						: h.ul.attr("data-slot", "events-list").children(
								options.data.events.map((ev) =>
									h.li
										.key(ev.ruleId)
										.attr("data-slot", "event-rule-item")
										.children(
											h.strong.children(ev.name),
											h.span.children(ev.trigger),
											Switch(h, {
												checked: ev.enabled,
												label: ev.enabled ? "Enabled" : "Paused",
												onToggle: (next) => options.callbacks.onEventToggle(ev.ruleId, next),
											}),
										),
								),
							),
			}),
		);
}
