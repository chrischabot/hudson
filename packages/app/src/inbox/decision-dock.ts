import type * as Html from "@effect/ui/html/Html";
import type { DecisionView } from "@hudson/protocol/decision-view";
import { renderIcon } from "@hudson/ui";
import { questionsOf } from "./choices.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";

export const DECISION_DOCK_ROWS_BEFORE_SCROLL = 4;

export type DockPriority = "p0" | "p1" | "p2" | "p3";

export interface DecisionDockItem {
	readonly itemId: string;
	readonly version: number;
	readonly priority: DockPriority;
	readonly question: string;
	readonly extraQuestionsCount: number;
	readonly questionId?: string | undefined;
	readonly warpName?: string;
	readonly warpColor?: string;
	readonly blockedOn?: string;
	readonly context: readonly string[];
	readonly options: readonly string[];
	readonly recommendedIndex: number | null;
	readonly consequential: boolean;
	readonly comparison?: DecisionView | null;
	readonly detail?: InboxDetail | null;
}

export interface DecisionDockState {
	readonly folded: boolean;
	readonly expandedId: string | null;
	readonly loneLockApplied: boolean;
	readonly revealedId: string | null;
	readonly items: readonly DecisionDockItem[];
}

export const EMPTY_DECISION_DOCK_STATE: DecisionDockState = {
	folded: true,
	expandedId: null,
	loneLockApplied: false,
	revealedId: null,
	items: [],
};

export function reconcileDecisionDock(
	previous: DecisionDockState,
	items: readonly DecisionDockItem[],
	revealId?: string | null,
): DecisionDockState {
	if (items.length === 0) {
		return EMPTY_DECISION_DOCK_STATE;
	}
	const ids = new Set(items.map((item) => item.itemId));
	if (revealId && ids.has(revealId)) {
		return {
			folded: false,
			expandedId: revealId,
			loneLockApplied: items.length === 1,
			revealedId: revealId,
			items,
		};
	}
	const keptExpanded =
		previous.expandedId !== null && ids.has(previous.expandedId) ? previous.expandedId : null;
	const loneAutoExpand =
		!previous.folded && keptExpanded === null && !previous.loneLockApplied && items.length === 1
			? (items[0]?.itemId ?? null)
			: keptExpanded;
	return {
		folded: previous.folded,
		expandedId: loneAutoExpand,
		loneLockApplied: previous.loneLockApplied || (loneAutoExpand !== null && items.length === 1),
		revealedId: previous.revealedId && ids.has(previous.revealedId) ? previous.revealedId : null,
		items,
	};
}

export function toggleDecisionDockFold(state: DecisionDockState): DecisionDockState {
	if (state.items.length === 0) return EMPTY_DECISION_DOCK_STATE;
	const nextFolded = !state.folded;
	if (!nextFolded && state.expandedId === null && state.items.length === 1) {
		return {
			...state,
			folded: false,
			expandedId: state.items[0]?.itemId ?? null,
			loneLockApplied: true,
		};
	}
	return {
		...state,
		folded: nextFolded,
	};
}

export function toggleDecisionDockRow(state: DecisionDockState, itemId: string): DecisionDockState {
	const nextExpanded = state.expandedId === itemId ? null : itemId;
	return {
		...state,
		folded: false,
		expandedId: nextExpanded,
		loneLockApplied: nextExpanded !== null ? state.loneLockApplied : false,
	};
}

export function visibleDockRows(
	items: readonly DecisionDockItem[],
	maxRows = DECISION_DOCK_ROWS_BEFORE_SCROLL,
): readonly DecisionDockItem[] {
	return items.slice(0, Math.max(1, maxRows));
}

const levelToDockPriority = (level: number): DockPriority =>
	level >= 4 ? "p0" : level === 3 ? "p1" : level === 2 ? "p2" : "p3";

export function decisionDockItemsFromInbox(data: InboxViewData): readonly DecisionDockItem[] {
	return data.shown
		.filter((item) => item.tab === "needs_you" && item.snoozedUntil === null)
		.map((item): DecisionDockItem => {
			const cachedDetail =
				data.detail?.itemId === item.itemId
					? data.detail
					: (data.cachedDetails?.[item.itemId] ?? null);
			const action = cachedDetail?.action ?? null;
			const questions = questionsOf(action);
			const firstQuestion = questions[0];
			const options =
				action?.kind === "decision"
					? action.card.options
					: action?.kind === "interaction" && action.form === "question"
						? (firstQuestion?.options?.map((o) => o.label) ?? ["Answer…"])
						: [];
			const recommendedIndex = action?.kind === "decision" ? action.recommended : null;
			return {
				itemId: item.itemId,
				version: item.revision,
				priority: levelToDockPriority(item.priority.level),
				question: item.ask || item.subject,
				extraQuestionsCount: Math.max(0, questions.length - 1),
				...(firstQuestion ? { questionId: firstQuestion.id } : {}),
				...(item.projectName ? { warpName: item.projectName } : {}),
				context: cachedDetail?.body ?? [],
				options,
				recommendedIndex,
				consequential: action?.kind === "decision" ? action.consequential : item.blocks > 0,
				comparison: cachedDetail?.proposal?.view ?? null,
				detail: cachedDetail,
			};
		});
}

export interface DecisionDockCallbacks<Msg> {
	readonly onToggleFold: () => Msg;
	readonly onToggleRow: (itemId: string) => Msg;
	readonly onDismiss: (itemId: string, version: number) => Msg;
	readonly onAnswer: (itemId: string, optionIndex: number) => Msg;
	readonly onExplain?: (itemId: string) => Msg;
	readonly onOpenDetail?: (itemId: string) => Msg;
}

const PRIORITY_LABEL: Readonly<Record<DockPriority, string>> = {
	p0: "P0",
	p1: "P1",
	p2: "P2",
	p3: "P3",
};

const PRIORITY_BG: Readonly<Record<DockPriority, string>> = {
	p0: "#dc2626",
	p1: "#d97706",
	p2: "#2563eb",
	p3: "#6b7280",
};

export function DecisionDockView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly state: DecisionDockState;
		readonly callbacks: DecisionDockCallbacks<Msg>;
	},
) {
	const { state, callbacks } = options;
	const total = state.items.length;
	if (total === 0) return null;
	const pillLabel = `${total} ${total === 1 ? "decision" : "decisions"}`;
	if (state.folded) {
		return h.aside
			.attrs({
				"data-slot": "decision-dock",
				"data-folded": "true",
				"aria-label": "Pending decisions",
			})
			.style({
				display: "inline-flex",
				alignItems: "center",
				marginBottom: "8px",
			})
			.children(
				h.button
					.attrs({
						type: "button",
						"data-slot": "decision-dock-pill",
						"aria-expanded": "false",
					})
					.style({
						display: "inline-flex",
						alignItems: "center",
						gap: "8px",
						height: "34px",
						padding: "0 12px",
						borderRadius: "17px",
						background: "var(--mc-paper, #fff)",
						border: "1px solid var(--mc-line, rgba(0,0,0,0.12))",
						boxShadow: "var(--mc-dock, 0 2px 10px rgba(0,0,0,0.08))",
						fontSize: "13px",
						fontWeight: "500",
					})
					.on("click", () => callbacks.onToggleFold())
					.children(
						h.span
							.attrs({ "data-slot": "decision-dock-badge" })
							.style({
								display: "inline-flex",
								alignItems: "center",
								padding: "2px 8px",
								borderRadius: "999px",
								background: "#eeb02e",
								color: "#1a1400",
								fontSize: "12px",
								fontWeight: "600",
							})
							.children(pillLabel),
						renderIcon(h, "chevron-up", { size: 14 }),
					),
			);
	}

	return h.aside
		.attrs({
			"data-slot": "decision-dock",
			"data-folded": "false",
			"data-rows": String(Math.min(DECISION_DOCK_ROWS_BEFORE_SCROLL, total)),
			"aria-label": "Pending decisions",
		})
		.style({
			display: "flex",
			flexDirection: "column",
			maxHeight: "55%",
			marginBottom: "8px",
			borderRadius: "14px",
			background: "var(--mc-paper, #fff)",
			border: "1px solid var(--mc-line, rgba(0,0,0,0.12))",
			boxShadow: "var(--mc-dock, 0 6px 20px rgba(0,0,0,0.12))",
			overflow: "hidden",
		})
		.children(
			h.div
				.attrs({ "data-slot": "decision-dock-header" })
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					height: "34px",
					padding: "0 12px",
					borderBottom: "1px solid var(--mc-hair, rgba(0,0,0,0.08))",
				})
				.children(
					h.span
						.attrs({ "data-slot": "decision-dock-badge" })
						.style({
							display: "inline-flex",
							alignItems: "center",
							padding: "2px 8px",
							borderRadius: "999px",
							background: "#eeb02e",
							color: "#1a1400",
							fontSize: "12px",
							fontWeight: "600",
						})
						.children(pillLabel),
					h.button
						.attrs({
							type: "button",
							"data-slot": "decision-dock-collapse",
							"aria-label": "Collapse decisions",
							"aria-expanded": "true",
						})
						.style({
							display: "inline-grid",
							placeItems: "center",
							width: "26px",
							height: "26px",
							borderRadius: "6px",
						})
						.on("click", () => callbacks.onToggleFold())
						.children(renderIcon(h, "chevron-down", { size: 14 })),
				),
			h.ul
				.attrs({ "data-slot": "decision-dock-list" })
				.style({
					margin: "0",
					padding: "0",
					listStyle: "none",
					overflowY: "auto",
					maxHeight: "220px",
				})
				.children(
					visibleDockRows(state.items).map((item) => {
						const expanded = state.expandedId === item.itemId;
						return h.li
							.key(item.itemId)
							.attrs({
								"data-slot": "decision-dock-row",
								"data-row-id": item.itemId,
								"data-priority": item.priority,
								"data-expanded": expanded ? "true" : "false",
							})
							.style({
								borderBottom: "1px solid var(--mc-hair, rgba(0,0,0,0.06))",
							})
							.children(
								h.div
									.attrs({ "data-slot": "decision-dock-row-grid" })
									.style({
										display: "grid",
										gridTemplateColumns: "auto minmax(0, 1fr) auto auto auto",
										alignItems: "center",
										gap: "8px",
										padding: "8px 12px",
									})
									.children(
										h.span
											.attrs({
												"data-slot": "decision-dock-priority",
												"data-priority": item.priority,
											})
											.style({
												display: "inline-flex",
												alignItems: "center",
												padding: "1px 6px",
												borderRadius: "4px",
												background: PRIORITY_BG[item.priority],
												color: "#fff",
												fontSize: "11px",
												fontWeight: "600",
											})
											.children(PRIORITY_LABEL[item.priority]),
										h.button
											.attrs({
												type: "button",
												"data-slot": "decision-dock-summary",
												"aria-expanded": expanded ? "true" : "false",
											})
											.style({
												textAlign: "start",
												minWidth: "0",
												overflow: "hidden",
												display: "-webkit-box",
												webkitLineClamp: "2",
												webkitBoxOrient: "vertical",
												fontSize: "13px",
												fontWeight: "500",
											})
											.on("click", () => callbacks.onToggleRow(item.itemId))
											.children(
												item.extraQuestionsCount > 0
													? `${item.question} + ${item.extraQuestionsCount} ${item.extraQuestionsCount === 1 ? "question" : "questions"}`
													: item.question,
											),
										item.warpName
											? h.span
													.attrs({ "data-slot": "decision-dock-warp" })
													.style({
														maxWidth: "120px",
														overflow: "hidden",
														textOverflow: "ellipsis",
														whiteSpace: "nowrap",
														fontSize: "12px",
														padding: "1px 7px",
														borderRadius: "999px",
														background: "var(--mc-hover, rgba(0,0,0,0.06))",
														...(item.warpColor ? { "--warp": item.warpColor } : {}),
													})
													.children(item.warpName)
											: h.span.attr("aria-hidden", "true"),
										expanded
											? h.span.attr("aria-hidden", "true")
											: h.button
													.attrs({
														type: "button",
														"data-slot": "decision-dock-dismiss",
														"aria-label": `Ignore ${item.question}`,
														title: "Ignore",
													})
													.style({
														display: "inline-grid",
														placeItems: "center",
														width: "18px",
														height: "18px",
														borderRadius: "4px",
													})
													.on("click", () => callbacks.onDismiss(item.itemId, item.version))
													.children(renderIcon(h, "close", { size: 12 })),
										h.button
											.attrs({
												type: "button",
												"data-slot": "decision-dock-chevron",
												"aria-label": expanded ? "Collapse row" : "Expand row",
											})
											.on("click", () => callbacks.onToggleRow(item.itemId))
											.children(
												renderIcon(h, expanded ? "chevron-down" : "chevron-right", { size: 14 }),
											),
									),
								expanded
									? h.div
											.attrs({ "data-slot": "decision-dock-detail" })
											.style({
												padding: "0 12px 10px 36px",
												display: "grid",
												gap: "8px",
												fontSize: "13px",
											})
											.children(
												item.blockedOn
													? h.p
															.attr("data-slot", "decision-dock-blocked")
															.style({ fontWeight: "500" })
															.children(item.blockedOn)
													: null,
												...item.context.map((paragraph, idx) =>
													h.p.key(`ctx-${idx}`).children(paragraph),
												),
												h.div
													.attrs({ "data-slot": "decision-dock-actions" })
													.style({ display: "flex", flexWrap: "wrap", gap: "6px" })
													.children(
														...item.options.map((label, idx) =>
															h.button
																.key(`opt-${idx}`)
																.attrs({
																	type: "button",
																	"data-slot": "decision-dock-option",
																	"data-option-index": String(idx),
																})
																.style({
																	display: "inline-flex",
																	alignItems: "center",
																	gap: "6px",
																	padding: "4px 10px",
																	borderRadius: "8px",
																	border: "1px solid var(--mc-line, rgba(0,0,0,0.14))",
																	background:
																		item.recommendedIndex === idx
																			? "var(--mc-hover, rgba(0,0,0,0.06))"
																			: "var(--mc-paper, #fff)",
																	fontSize: "13px",
																	fontWeight: item.recommendedIndex === idx ? "600" : "450",
																})
																.on("click", () => callbacks.onAnswer(item.itemId, idx))
																.children(
																	h.kbd
																		.attr("aria-hidden", "true")
																		.style({ fontSize: "11px", opacity: "0.7" })
																		.children(String.fromCharCode(65 + idx)),
																	h.span.children(label),
																	item.recommendedIndex === idx
																		? h.span
																				.attr("data-slot", "inbox-recommended-badge")
																				.style({ fontSize: "11px", opacity: "0.75" })
																				.children("Recommended")
																		: null,
																),
														),
														callbacks.onExplain
															? h.button
																	.attrs({ type: "button", "data-slot": "decision-dock-explain" })
																	.on("click", () => callbacks.onExplain?.(item.itemId))
																	.children("Explain")
															: null,
														callbacks.onOpenDetail
															? h.button
																	.attrs({ type: "button", "data-slot": "decision-dock-open" })
																	.on("click", () => callbacks.onOpenDetail?.(item.itemId))
																	.children("Open")
															: null,
													),
											)
									: null,
							);
					}),
				),
		);
}
