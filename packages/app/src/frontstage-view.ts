import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import {
	ArtifactViewer,
	DiffViewer,
	renderHtmlBodyRef,
	renderHudsonUiSpec,
	renderHudsonUiSpecRef,
} from "@hudson/elements";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { ExecutiveRoomState } from "@hudson/protocol/decisions-executive";
import type { Backstage, InspectorPage, SetupState } from "@hudson/protocol/frontstage";
import { BodyRefSchema } from "@hudson/shared/conversation";
import { HudsonUiSpecSchema } from "@hudson/shared/ui-catalog";
import { Badge, Button, ButtonGroup, Card, Drawer, renderIcon } from "@hudson/ui";
import * as Schema from "effect/Schema";
import type { ElementsEvent } from "./elements-actions.ts";
import { missionDrawerSections } from "./mission-briefings-view.ts";
import { projectDocumentsSection } from "./project-documents-view.ts";
import { roleLabel, roomAction, setupModal } from "./setup-view.ts";
import type { ProjectReportData } from "./workspace-views/types.ts";

const RoomPresentation = Schema.Union([
	Schema.Struct({
		presentation: Schema.Literal("html_render"),
		html: Schema.optionalKey(Schema.String),
		htmlRef: Schema.optionalKey(BodyRefSchema),
		title: Schema.String,
		height: Schema.optionalKey(Schema.Int),
	}),
	Schema.Struct({
		presentation: Schema.Literal("ui_render"),
		summary: Schema.String,
		title: Schema.String,
		spec: Schema.optionalKey(Schema.fromJsonString(HudsonUiSpecSchema)),
		specRef: Schema.optionalKey(BodyRefSchema),
	}),
	Schema.Struct({
		presentation: Schema.Literal("suggest_replies"),
		options: Schema.Array(Schema.String),
		prompt: Schema.optionalKey(Schema.String),
	}),
]);
type Presentation = typeof RoomPresentation.Type;
export function roomPresentations(rows: unknown) {
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((row) => {
		const structured = row?.payload?.result?.structured;
		if (
			!structured ||
			row.kind !== "tool_result" ||
			!Number.isSafeInteger(row.id) ||
			row.payload.isError ||
			row.payload.toolName !== structured?.presentation
		)
			return [];
		const p = Schema.decodeUnknownOption(RoomPresentation)(structured);
		if (p._tag === "None") return [];
		const { value } = p;
		const html = value.presentation === "html_render" ? value.html : undefined;
		const callId = [row.payload.callId, row.payload.toolCallId].find(
			(candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
		);
		return [
			{
				id: row.id as number,
				callId: callId ?? String(row.id),
				value,
				...(html === undefined ? {} : { digest: sha256Hex(html) }),
			},
		];
	});
}
export interface FrontstageData {
	readonly roomBinding?: { readonly thread: string; readonly scope: string };
	readonly room?: ExecutiveRoomState | undefined;
	readonly decisionLink?: { readonly id: string; readonly version: number } | undefined;
	readonly presentations?: readonly {
		id: number;
		callId: string;
		value: Presentation;
		digest?: string;
	}[];
	readonly setup?: SetupState | null;
	readonly setupOpen?: boolean;
	readonly memoriesOpen?: boolean;
	readonly backstage?: Backstage | null;
	readonly inspector?: InspectorPage | null;
	readonly roomError?: string | undefined;
	readonly openingError?: string | undefined;
	readonly briefingError?: string | undefined;
	readonly reports?: readonly ProjectReportData[];
	readonly readBriefings?: readonly string[];
	readonly drawerError?: string;
	readonly setupDirectory?: readonly {
		id: string;
		name: string;
		state: string;
		status?: string | undefined;
	}[];
	readonly projectStatus?: string;
	readonly setupError?: string;
	readonly memoryStatus?: string;
	readonly editingMemory?: { readonly memoryId: string; readonly text: string } | undefined;
	readonly confirmingForgetMemoryId?: string | undefined;
	readonly memoryBusyId?: string | undefined;
	readonly answerStatus?: string;
	readonly controlStatus?: string;
	readonly controlSubject?: string;
	readonly preauthCards?: PreauthCardsData | undefined;
	readonly roomExtras?: unknown;
}
export interface HireNoticeCardItem {
	readonly projectId: string;
	readonly staffId: string;
	readonly noticeId: string;
	readonly roleId: string;
	readonly requests: readonly { readonly kind: string; readonly statement: string }[];
}
export interface GuardSuggestionCardItem {
	readonly count: number;
	readonly preauth: Readonly<Record<string, unknown>> & {
		readonly id: string;
		readonly kind: string;
		readonly statement: string;
		readonly scope: Readonly<Record<string, unknown>> & { readonly kind: string };
	};
}
export interface PreauthCardsData {
	readonly hireNotices: readonly HireNoticeCardItem[];
	readonly suggestions: readonly GuardSuggestionCardItem[];
	readonly dismissedIds?: readonly string[];
	readonly busyKey?: string | undefined;
	readonly status?: string | undefined;
	readonly error?: string | undefined;
}
const FRIENDLY_LABELS: Readonly<Record<string, string>> = {
	spend: "Spending",
	send: "Sending messages",
	action: "Tool actions",
	account: "Account",
	project: "Project",
	role: "Role",
};
const friendlyKind = (kind: string) => FRIENDLY_LABELS[kind] ?? kind.replaceAll("_", " ");
export type RoomExtrasRenderer = <Msg>(
	h: Html.H<Msg>,
	data: FrontstageData,
	drawer: typeof Drawer,
) => View.Input<Msg>;

export function frontstageHeaderControls<Msg>(h: Html.H<Msg>, data: FrontstageData) {
	const specialists = data.room?.activity?.specialists ?? 0;
	const missions = data.room?.activity?.missions ?? 0;
	const activeCount = specialists + missions;
	const activityLabel = `${specialists} ${specialists === 1 ? "specialist" : "specialists"} active · ${missions} ${missions === 1 ? "mission" : "missions"} running`;
	return [
		h.button
			.attrs({
				type: "button",
				"data-slot": "header-icon-button",
				"data-room-action": "drawer",
				"data-active": data.backstage ? "true" : "false",
				"aria-expanded": data.backstage ? "true" : "false",
				"aria-label": activityLabel,
				title: `Activity (${activityLabel})`,
			})
			.children(
				renderIcon(h, "activity", { size: 16 }),
				activeCount > 0
					? h.span.attr("data-slot", "header-icon-badge").children(String(activeCount))
					: null,
			),
		h.button
			.attrs({
				type: "button",
				"data-slot": "header-icon-button",
				"data-room-action": "watches",
				"aria-label": "Watches & signals",
				title: "Watches & signals",
			})
			.children(renderIcon(h, "radio", { size: 16 })),
	];
}

export function frontstageInlineContent<Msg>(
	h: Html.H<Msg>,
	data: FrontstageData,
	callbacks: {
		onComposerChange: (thread: string, value: string, caret: number) => Msg;
		onElements?: ((thread: string, event: ElementsEvent) => Msg) | undefined;
	},
) {
	const draft = (label: string, text: string) =>
		Button(h, {
			variant: "outline",
			size: "sm",
			children: label,
			onPress: callbacks.onComposerChange(data.roomBinding?.thread ?? "", text, text.length),
		});
	const alert = (message?: string) =>
		message
			? h.p.attrs({ role: "alert", "data-slot": "room-inline-alert" }).children(message)
			: null;
	const preauth = data.preauthCards;
	const dismissed = new Set(preauth?.dismissedIds ?? []);
	const hireNotices = (preauth?.hireNotices ?? []).filter(
		(n) => !dismissed.has(`hire:${n.projectId}:${n.staffId}:${n.noticeId}`),
	);
	const suggestions = (preauth?.suggestions ?? []).filter(
		(s) => !dismissed.has(`suggestion:${s.preauth.id}`),
	);
	const held =
		data.roomBinding?.scope.startsWith("proj_") &&
		(data.projectStatus === "paused" || data.projectStatus === "archived")
			? data.projectStatus
			: undefined;
	const hasContent = Boolean(
		held ||
			data.roomError ||
			data.openingError ||
			data.drawerError ||
			data.controlStatus ||
			data.answerStatus ||
			preauth?.status ||
			preauth?.error ||
			hireNotices.length > 0 ||
			suggestions.length > 0 ||
			(data.presentations && data.presentations.length > 0),
	);
	if (!hasContent) return null;
	return h.div.attr("data-slot", "frontstage-inline").children(
		held
			? h.div
					.attrs({ role: "status", "data-slot": "project-held-banner" })
					.children(
						h.p.children(
							held === "archived"
								? "This project is archived. Missions and scheduled checks are stopped and it is listed under Archived in Projects. Restore it to start them again."
								: "This project is paused. Missions and scheduled checks wait until you resume it.",
						),
						roomAction(
							h,
							"project-resume",
							held === "archived" ? "Restore project" : "Resume project",
							data.roomBinding?.scope ?? "",
							"primary",
						),
					)
			: null,
		alert(data.roomError),
		alert(data.openingError),
		alert(data.drawerError),
		alert(preauth?.error),
		hireNotices.map((n) => {
			const cardKey = `hire:${n.projectId}:${n.staffId}:${n.noticeId}`;
			const busy = preauth?.busyKey === cardKey;
			return Card(h, {
				surface: "salver",
				size: "sm",
				title: `Permissions for the new ${roleLabel(n.roleId).toLowerCase()}`,
				description: "Requested when the project manager hired this specialist",
				children:
					n.requests.length > 1
						? h.ul.children(
								n.requests.map((r, idx) =>
									h.li.key(String(idx)).children(
										h.label.attr("data-slot", "setting-row").children(
											h.input.attrs({
												type: "checkbox",
												"data-hire-request-index": String(idx),
												checked: "",
											}),
											h.span.children(`${friendlyKind(r.kind)}: ${r.statement}`),
										),
									),
								),
							)
						: h.ul.children(
								n.requests.map((r, idx) =>
									h.li.key(String(idx)).children(`${friendlyKind(r.kind)}: ${r.statement}`),
								),
							),
				footer: ButtonGroup(h, {
					ariaLabel: `Actions for hire notice ${n.noticeId}`,
					children: [
						Button(h, {
							variant: "default",
							size: "sm",
							disabled: busy,
							children: busy ? "Preauthorising…" : "Preauthorise",
						}).attrs({
							"data-room-action": "preauth-hire-approve",
							"data-room-value": JSON.stringify({
								projectId: n.projectId,
								staffId: n.staffId,
								noticeId: n.noticeId,
							}),
						}),
						Button(h, {
							variant: "outline",
							size: "sm",
							disabled: busy,
							children: "Dismiss",
						}).attrs({
							"data-room-action": "preauth-card-dismiss",
							"data-room-value": cardKey,
						}),
						Button(h, {
							variant: "ghost",
							size: "sm",
							disabled: busy,
							children: "Manage",
						}).attrs({
							"data-room-action": "preauth-manage",
							"data-room-value": "",
						}),
					],
				}),
			})
				.key(`hire-card:${n.noticeId}`)
				.attr("data-hire-notice-card", n.noticeId);
		}),
		suggestions.map((s) => {
			const cardKey = `suggestion:${s.preauth.id}`;
			const busy = preauth?.busyKey === cardKey;
			return Card(h, {
				surface: "salver",
				size: "sm",
				title: "Suggested standing approval",
				description: `Approved ${s.count} times recently`,
				headerExtra: h.span
					.attr("data-slot", "drawer-row-actions")
					.children(
						Badge(h, { variant: "outline", children: friendlyKind(s.preauth.kind) }),
						Badge(h, { variant: "secondary", children: friendlyKind(s.preauth.scope.kind) }),
					),
				children: h.p.children(s.preauth.statement),
				footer: ButtonGroup(h, {
					ariaLabel: `Actions for suggestion ${s.preauth.id}`,
					children: [
						Button(h, {
							variant: "default",
							size: "sm",
							disabled: busy,
							children: busy ? "Preauthorising…" : "Preauthorise",
						}).attrs({
							"data-room-action": "preauth-suggestion-approve",
							"data-room-value": JSON.stringify(s.preauth),
						}),
						Button(h, {
							variant: "outline",
							size: "sm",
							disabled: busy,
							children: "Dismiss",
						}).attrs({
							"data-room-action": "preauth-card-dismiss",
							"data-room-value": cardKey,
						}),
						Button(h, {
							variant: "ghost",
							size: "sm",
							disabled: busy,
							children: "Manage",
						}).attrs({
							"data-room-action": "preauth-manage",
							"data-room-value": "",
						}),
					],
				}),
			})
				.key(`suggestion-card:${s.preauth.id}`)
				.attr("data-guard-suggestion-card", s.preauth.id);
		}),
		preauth?.status
			? h.p.attrs({ role: "status", "data-slot": "room-status-pill" }).children(preauth.status)
			: null,
		data.presentations?.map(({ callId, digest, id, value: p }) =>
			h.section
				.key(callId)
				.attr("data-slot", "room-presentation")
				.children(
					p.presentation === "html_render"
						? p.html !== undefined
							? [
									ArtifactViewer(h, {
										viewerId: `room-${id}`,
										title: p.title,
										revision: id,
										html: p.html,
										...(p.height ? { height: p.height } : {}),
									}),
									Button(h, {
										variant: "outline",
										size: "sm",
										children: "Open and comment",
									}).attrs({
										"data-review-digest": digest ?? "",
										"aria-label": `Open ${p.title} and comment`,
									}),
								]
							: p.htmlRef !== undefined
								? renderHtmlBodyRef(
										h,
										p.htmlRef,
										`room-${id}`,
										p.title,
										"",
										"dark",
										p.height ?? 360,
									)
								: null
						: p.presentation === "ui_render"
							? h.article.attrs({ "data-slot": "room-ui-card", "data-call-id": callId }).children(
									h.h3.children(p.title),
									h.p.children(p.summary),
									p.spec !== undefined
										? renderHudsonUiSpec(h, p.spec, callId, (actionCallId, action, params) =>
												callbacks.onElements?.(data.roomBinding?.thread ?? "", {
													_tag: "UiSpecAction",
													callId: actionCallId,
													action,
													params,
												}),
											)
										: p.specRef !== undefined
											? renderHudsonUiSpecRef(h, p.specRef, callId, "", (callId, action, params) =>
													callbacks.onElements?.(data.roomBinding?.thread ?? "", {
														_tag: "UiSpecAction",
														callId,
														action,
														params,
													}),
												)
											: null,
								)
							: h.div
									.attr("data-slot", "room-suggested-replies")
									.children(
										p.prompt ? h.p.children(p.prompt) : null,
										h.div
											.attr("data-slot", "room-suggested-options")
											.children(p.options.map((label) => draft(label, label))),
									),
				),
		),
		data.controlStatus
			? h.output
					.attrs({
						"data-slot": "room-status-pill",
						"aria-label": "Request status",
						"data-receipt-subject": data.controlSubject ?? "",
					})
					.children(data.controlStatus)
			: null,
		data.answerStatus
			? h.p.attrs({ role: "status", "data-slot": "room-status-pill" }).children(data.answerStatus)
			: null,
	);
}

export function memoryRowControls<Msg>(
	h: Html.H<Msg>,
	memory: { readonly memoryId: string; readonly text: string },
	data: FrontstageData,
	callbacks: {
		readonly onMemoryCorrect: (memoryId: string) => Msg;
		readonly onMemoryForget: (memoryId: string) => Msg;
	},
	correctVariant: "outline" | "secondary" = "outline",
) {
	const busy = data.memoryBusyId === memory.memoryId;
	if (data.editingMemory?.memoryId === memory.memoryId) {
		return h.form
			.key(`memory-edit-form:${memory.memoryId}`)
			.attrs({
				"data-slot": "drawer-row-actions",
				"data-memory-edit-form": memory.memoryId,
			})
			.children(
				h.input
					.key(`memory-edit-input:${memory.memoryId}`)
					.class("hudson-input")
					.attrs({
						"data-slot": "input",
						"data-memory-edit-input": memory.memoryId,
						type: "text",
						name: "text",
						"aria-label": "Correct memory",
						value: data.editingMemory.text,
						required: "",
						...(busy ? { disabled: "" } : {}),
					}),
				Button(h, {
					type: "submit",
					variant: "default",
					size: "sm",
					disabled: busy,
					children: busy ? "Saving…" : "Save",
				}),
				Button(h, {
					variant: "outline",
					size: "sm",
					disabled: busy,
					children: "Cancel",
				}).attrs({
					"data-memory-action": "cancel",
					"data-memory-target": memory.memoryId,
				}),
			);
	}
	if (data.confirmingForgetMemoryId === memory.memoryId) {
		return h.div
			.key(`memory-confirm-actions:${memory.memoryId}`)
			.attr("data-slot", "drawer-row-actions")
			.children(
				Button(h, {
					variant: "destructive",
					size: "sm",
					disabled: busy,
					children: busy ? "Forgetting…" : "Confirm forget",
				}).attrs({
					"data-memory-action": "confirm-forget",
					"data-memory-target": memory.memoryId,
				}),
				Button(h, {
					variant: "outline",
					size: "sm",
					disabled: busy,
					children: "Cancel",
				}).attrs({
					"data-memory-action": "cancel",
					"data-memory-target": memory.memoryId,
				}),
			);
	}
	return h.div
		.key(`memory-row-actions:${memory.memoryId}`)
		.attr("data-slot", "drawer-row-actions")
		.children(
			Button(h, {
				variant: correctVariant,
				size: "sm",
				disabled: busy,
				onPress: callbacks.onMemoryCorrect(memory.memoryId),
				children: "Correct memory",
			}),
			Button(h, {
				variant: "destructive",
				size: "sm",
				disabled: busy,
				onPress: callbacks.onMemoryForget(memory.memoryId),
				children: "Forget permanently",
			}),
		);
}

export function frontstageOverlays<Msg>(
	h: Html.H<Msg>,
	data: FrontstageData & { readonly memories: readonly { memoryId: string; text: string }[] },
	callbacks: {
		onRoomDrawerChange?: ((open: boolean) => Msg) | undefined;
		onMemoryCorrect: (id: string) => Msg;
		onMemoryForget: (id: string) => Msg;
		onElements?: ((thread: string, event: ElementsEvent) => Msg) | undefined;
	},
	roomExtrasRenderer?: RoomExtrasRenderer,
) {
	const action = (
		id: string,
		label: string,
		value = "",
		variant: "ghost" | "outline" | "primary" = "outline",
	) => roomAction(h, id, label, value, variant);
	const { backstage: drawer, inspector } = data;
	const page = drawer?.page ?? 0;
	return h.div.attr("data-slot", "frontstage-overlays").children(
		Drawer(h, {
			key: "executive-backstage",
			id: "executive-backstage",
			title: "Team & Plan",
			open: !!drawer,
			onOpenChange: callbacks.onRoomDrawerChange,
			swipeDirection: "right",
			children: drawer
				? h.aside
						.attrs({
							"aria-label": "Team & Plan Drawer",
							"data-slot": "backstage-drawer",
						})
						.children(
							page > 0 || drawer.hasMore
								? h.div
										.attr("data-slot", "drawer-pagination")
										.children(
											page > 0
												? action("backstage-page", "Previous page", String(page - 1), "outline")
												: null,
											drawer.hasMore
												? action("backstage-page", "Next page", String(page + 1), "outline")
												: null,
										)
								: null,
							missionDrawerSections(h, drawer, data.reports, data.readBriefings),
							h.section.attr("data-slot", "drawer-section").children(
								h.h3.attr("data-slot", "drawer-section-title").children("Roster"),
								h.div.attr("data-slot", "drawer-card-list").children(
									drawer.roster.map((r) =>
										h.div
											.key(r.thread)
											.attr("data-slot", "drawer-roster-row")
											.children(
												h.span.attr("data-slot", "drawer-roster-info").children(
													h.strong.children(r.title || roleLabel(r.role)),
													r.title && r.title !== roleLabel(r.role)
														? h.span.children(roleLabel(r.role))
														: null,
													Badge(h, {
														variant: r.state === "active" ? "secondary" : "outline",
														children: r.state.charAt(0).toUpperCase() + r.state.slice(1),
													}),
												),
												r.charter
													? h.p.attr("data-slot", "drawer-roster-charter").children(r.charter)
													: null,
												h.div
													.attr("data-slot", "drawer-row-actions")
													.children(
														action("history", "History", r.thread, "ghost"),
														action("log", "Log", r.thread, "ghost"),
													),
											),
									),
								),
							),
							projectDocumentsSection(
								h,
								drawer,
								data.roomBinding !== undefined && !data.roomBinding.scope.startsWith("proj_"),
							),
							h.section.attr("data-slot", "drawer-section").children(
								h.h3.attr("data-slot", "drawer-section-title").children("Strategic memory & wiki"),
								drawer.memory.length
									? h.div.attr("data-slot", "drawer-card-list").children(
											drawer.memory.map((m) =>
												h.details
													.key(m.id)
													.attrs({
														"data-slot": "drawer-disclosure",
														"data-receipt-subject": m.id,
													})
													.children(
														h.summary.children((m.page ? `${m.page} · ` : "") + m.subject),
														h.div
															.attr("data-slot", "drawer-disclosure-body")
															.children(
																h.p.children(m.text),
																h.div
																	.attr("data-slot", "drawer-row-actions")
																	.children(
																		m.page
																			? action("wiki", "Read wiki page", m.id, "outline")
																			: null,
																		h.small
																			.attr("data-slot", "drawer-card-meta")
																			.children(
																				`Revision ${m.revision}${m.canUndo ? " · Undo available" : " · Undo unavailable"}`,
																			),
																	),
															),
													),
											),
										)
									: h.p.attr("data-slot", "drawer-empty").children("No strategic memory entries."),
								drawer.redactions
									? h.p
											.attr("data-slot", "drawer-card-meta")
											.children(
												`${drawer.redactions} ${drawer.redactions === 1 ? "memory" : "memories"} forgotten`,
											)
									: null,
								drawer.pendingMirrors
									? h.p
											.attr("data-slot", "drawer-card-meta")
											.children(
												`${drawer.pendingMirrors} edited Markdown mirrors still need redaction.`,
											)
									: null,
							),
							h.section.attr("data-slot", "drawer-section").children(
								h.h3.attr("data-slot", "drawer-section-title").children("Artifacts and diffs"),
								drawer.evidence.length
									? h.div.attr("data-slot", "drawer-card-list").children(
											drawer.evidence.map((e) =>
												h.div
													.key(e.id)
													.attr("data-slot", "drawer-roster-row")
													.children(action("proof", e.title, e.id, "ghost")),
											),
										)
									: h.p.attr("data-slot", "drawer-empty").children("No artifacts yet."),
							),
							inspector
								? h.section
										.attrs({
											"aria-label": "Inspector",
											"data-slot": "drawer-inspector",
											"data-receipt-subject": inspector.subjectId ?? "",
										})
										.children(
											h.div.attr("data-slot", "drawer-card-header").children(
												h.h3.attr("data-slot", "drawer-section-title").children(inspector.title),
												Button(h, {
													variant: "outline",
													size: "sm",
													onPress: callbacks.onElements?.(data.roomBinding?.thread ?? "", {
														_tag: "DockOpen",
														kind: inspector.diff ? "diff" : "log",
														key: inspector.diff?.id ?? inspector.subjectId ?? inspector.title,
														title: inspector.title,
														text: inspector.text,
														...(inspector.diff
															? { before: inspector.diff.before, after: inspector.diff.after }
															: {}),
													}),
													children: "Open in panel",
												}),
											),
											inspector.diff
												? DiffViewer(h, {
														viewerId: `proof-${inspector.diff.id}`,
														fileName: inspector.title,
														before: inspector.diff.before,
														after: inspector.diff.after,
													})
												: h.pre
														.attr("data-slot", "drawer-log-pre")
														.children(inspector.text || "No entries."),
											inspector.next !== null
												? h.div
														.attr("data-slot", "drawer-row-actions")
														.children(
															action(
																"next",
																"Next page",
																JSON.stringify([inspector.next, inspector.charOffset ?? 0]),
																"outline",
															),
														)
												: null,
										)
								: null,
						)
				: h.div,
		}),
		Drawer(h, {
			key: "executive-memories",
			id: "executive-memories",
			title: "Saved memories",
			open: data.memoriesOpen === true,
			swipeDirection: "right",
			children: h.aside
				.attrs({ "aria-label": "Saved memories", "data-slot": "memories-drawer" })
				.children(
					data.memoryStatus
						? h.p
								.attrs({ role: "status", "data-slot": "room-status-pill" })
								.children(data.memoryStatus)
						: null,
					data.memories.length
						? h.div.attr("data-slot", "drawer-card-list").children(
								data.memories.map((m) =>
									h.article
										.key(m.memoryId)
										.attrs({
											"data-slot": "drawer-card",
											"data-memory-id": m.memoryId,
										})
										.children(
											h.p.children(m.text),
											memoryRowControls(h, m, data, callbacks, "outline"),
										),
								),
							)
						: h.p.attr("data-slot", "drawer-empty").children("No saved memories yet."),
				),
		}),
		data.setupOpen === true ? setupModal(h, data) : null,
		roomExtrasRenderer?.(h, data, Drawer),
	);
}
