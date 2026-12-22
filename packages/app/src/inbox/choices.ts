import type * as Html from "@effect/ui/html/Html";
import type { InboxAction } from "@hudson/protocol/ssp/inbox";
import { renderIcon } from "@hudson/ui";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { comments } from "../shared/words.ts";
import { optionView } from "./comparison.ts";
import type { InboxDetail } from "./model.ts";
import type { Emit } from "./rows.ts";

const Question = Schema.Struct({
	id: Schema.String,
	header: Schema.optionalKey(Schema.String),
	question: Schema.String,
	multiSelect: Schema.optionalKey(Schema.Boolean),
	options: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) }),
		),
	),
});

export const questionsOf = (action: InboxAction | null): readonly (typeof Question.Type)[] =>
	action?.kind === "interaction" && action.form === "question"
		? Option.getOrElse(
				Schema.decodeUnknownOption(Schema.Array(Question))(action.payload.questions),
				() => [],
			)
		: [];

const BUTTON_CHARS = 36;

interface AnswerPlan {
	readonly layout: "buttons" | "menu" | "list";
	readonly primary: number | null;
	readonly others: readonly number[];
}

// invariant(mission-control-08): each answer is written once, on the control that gives it; a recommended answer is the prominent button and is never restated in prose or in a second list.
function answerPlan({ action, choice, proposal, scopeOpen }: InboxDetail): AnswerPlan {
	if (action?.kind !== "decision") return { layout: "buttons", primary: null, others: [] };
	const { options } = action.card;
	const lead = action.recommended ?? (options.length === 1 ? 0 : null);
	const primary = choice ?? lead;
	const compared = proposal?.view != null && proposal.view.kind !== "instruction";
	if (proposal && (proposal.outcomes.length > 0 || compared)) {
		const held = primary !== null && stopped({ proposal }, primary) !== null;
		return { layout: "list", primary: held && choice === null ? null : primary, others: [] };
	}
	const others = scopeOpen ? [] : options.flatMap((_, index) => (index === primary ? [] : [index]));
	if (lead !== null) return { layout: others.length > 1 ? "menu" : "buttons", primary, others };
	return options.length === 2 && options.every((option) => option.length <= BUTTON_CHARS)
		? { layout: "buttons", primary, others }
		: { layout: "list", primary, others: [] };
}

export const stopped = (
	{ proposal }: Pick<InboxDetail, "proposal">,
	index: number,
): string | null => proposal?.outcomes.find((outcome) => outcome.option === index)?.blocked ?? null;

export const sharedHold = ({ proposal }: Pick<InboxDetail, "proposal">): string | null => {
	const reasons = proposal?.outcomes.flatMap((outcome) => outcome.blocked ?? []) ?? [];
	return reasons.length > 1 && new Set(reasons).size === 1 ? (reasons[0] ?? null) : null;
};

interface PrimaryAction {
	readonly label: string;
	readonly event: "primary" | "scope" | "team";
	readonly stage?: string;
	readonly enabled: boolean;
}

export const pickedComments = (
	action: Extract<InboxAction, { kind: "shared" }>,
	{ left }: Pick<InboxDetail, "left">,
) => action.comments.filter(({ id }) => !left.includes(id));

export function primaryAction(detail: InboxDetail): PrimaryAction | null {
	const { action } = detail;
	if (action === null) {
		const stuck = detail.item?.tab === "needs_you" && detail.plan?.stages.find(({ hold }) => hold);
		return stuck
			? { label: "Choose another agent", event: "team", stage: stuck.stage, enabled: true }
			: null;
	}
	if (action.kind === "open") return { label: action.label, event: "primary", enabled: true };
	if (action.kind === "shared") {
		const picked = pickedComments(action, detail).length;
		const all = picked === action.comments.length;
		return {
			label:
				picked === 0
					? "Pick a comment"
					: `Apply ${all && picked > 1 ? "all " : ""}${comments(picked)}`,
			event: "primary",
			enabled: picked > 0,
		};
	}
	if (action.kind === "review") {
		const done = detail.change?.changes.every((change) => change.outcome === "applied");
		return {
			label: action.output === null ? "Set aside" : done ? "Looks right" : "Keep this version",
			event: "primary",
			enabled: true,
		};
	}
	if (action.kind === "decision") {
		const { layout, primary } = answerPlan(detail);
		if (primary === null)
			return layout === "list" ? { label: "Send answer", event: "primary", enabled: false } : null;
		if (stopped(detail, primary) !== null)
			return { label: "Send answer", event: "primary", enabled: false };
		return action.consequential && !detail.scopeOpen
			? { label: "Review request", event: "scope", enabled: true }
			: {
					label:
						layout === "list" && !detail.scopeOpen
							? "Send answer"
							: (action.card.options[primary] ?? "Send answer"),
					event: "primary",
					enabled: true,
				};
	}
	if (action.form === "question") {
		const ready = questionsOf(action).every(
			(q) =>
				(detail.answers.selected[q.id]?.length ?? 0) > 0 ||
				(detail.answers.text[q.id]?.trim().length ?? 0) > 0,
		);
		return { label: ready ? "Send answer" : "Choose an answer", event: "primary", enabled: ready };
	}
	if (action.form === "approval" || action.form === "payment" || action.form === "plan_review") {
		const noun =
			action.form === "payment" ? "payment" : action.form === "plan_review" ? "plan" : "request";
		return detail.scopeOpen
			? {
					label: action.form === "approval" ? "Allow once" : `Approve this ${noun}`,
					event: "primary",
					enabled: true,
				}
			: { label: `Review ${noun}`, event: "scope", enabled: true };
	}
	return { label: "Open the form", event: "primary", enabled: true };
}

function answerRow<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	{ chosen, index, option }: { option: string; index: number; chosen: boolean },
	emit: Emit<Msg>,
) {
	const { action, proposal } = detail;
	const outcome = proposal?.outcomes.find((entry) => entry.option === index);
	const why =
		action?.kind === "decision" && action.recommended === index ? (proposal?.why ?? null) : null;
	const shared = sharedHold(detail);
	const reason = outcome?.blocked === shared ? null : outcome?.blocked;
	const extra = optionView(h, detail, index);
	const more = extra !== null || [outcome?.result, why, outcome?.risk, reason].some(Boolean);
	const described = [
		more ? `answer-${index}-more` : "",
		outcome?.blocked && shared ? "answers-held" : "",
	].filter(Boolean);
	const isRecommended = action?.kind === "decision" && action.recommended === index;
	return h.label
		.key(option)
		.attrs({
			"data-option-index": String(index),
			"data-checked": chosen ? "true" : "false",
			"data-blocked": outcome?.blocked ? "true" : "false",
		})
		.children(
			h.input
				.attrs({
					type: "radio",
					name: `choice-${detail.itemId}`,
					"aria-labelledby": `answer-${index}`,
					...(described.length > 0 ? { "aria-describedby": described.join(" ") } : {}),
				})
				.checked(chosen)
				.on("change", () => emit({ kind: "choose", index })),
			h.span.attr("id", `answer-${index}`).children(option),
			isRecommended
				? h.span
						.attrs({ "data-slot": "inbox-recommended-badge" })
						.style({
							fontSize: "12px",
							fontWeight: "600",
							padding: "1px 7px",
							borderRadius: "999px",
							background: "var(--mc-hover)",
						})
						.children("Recommended")
				: null,
			h.kbd
				.attrs({ "data-slot": "inbox-option-key", "aria-hidden": "true" })
				.style({
					marginInlineStart: "auto",
					padding: "1px 6px",
					borderRadius: "5px",
					border: "1px solid var(--mc-line)",
					fontSize: "12px",
				})
				.children(String.fromCharCode(65 + index)),
			more
				? h.div
						.attrs({ id: `answer-${index}-more`, "data-slot": "inbox-outcome" })
						.children(
							outcome?.result ? h.p.children(outcome.result) : null,
							why ? h.p.children(why) : null,
							extra,
							outcome?.risk
								? h.p
										.attr("data-tone", "risk")
										.children(renderIcon(h, "warning", { size: 15 }), outcome.risk)
								: null,
							reason
								? h.p
										.attr("data-tone", "blocked")
										.children(renderIcon(h, "clock", { size: 15 }), reason)
								: null,
						)
				: null,
		);
}

export function choices<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { action } = detail;
	if (action?.kind === "decision") {
		const plan = answerPlan(detail);
		if (plan.layout !== "list") return null;
		return h.div
			.attrs({ role: "radiogroup", "aria-label": "Answers", "data-slot": "inbox-choices" })
			.children(
				action.card.options.map((option, index) =>
					answerRow(h, detail, { option, index, chosen: plan.primary === index }, emit),
				),
			);
	}
	const questionList = questionsOf(action);
	return questionList.map((question) =>
		h.fieldset
			.key(question.id)
			.attr("data-slot", "inbox-choices")
			.children(
				h.legend
					.attr("data-said", question.question === detail.item?.ask ? "true" : "false")
					.children(question.question),
				(question.options ?? []).map((option, optIndex) => {
					const on = detail.answers.selected[question.id]?.includes(option.label) === true;
					return h.label
						.key(option.label)
						.attrs({
							"data-option-index": String(optIndex),
							"data-checked": on ? "true" : "false",
						})
						.children(
							h.input
								.attrs({
									type: question.multiSelect ? "checkbox" : "radio",
									name: `question-${question.id}`,
								})
								.checked(on)
								.on("change", () =>
									emit({
										kind: "answer",
										id: question.id,
										value: option.label,
										index: question.multiSelect ? 1 : 0,
									}),
								),
							h.span.children(option.label),
							option.description ? h.small.children(option.description) : null,
							h.kbd
								.attrs({ "data-slot": "inbox-option-key", "aria-hidden": "true" })
								.style({
									marginInlineStart: "auto",
									padding: "1px 6px",
									borderRadius: "5px",
									border: "1px solid var(--mc-line)",
									fontSize: "12px",
								})
								.children(String.fromCharCode(65 + optIndex)),
						);
				}),
				h.input
					.attrs({
						type: "text",
						"data-slot": "inbox-answer-text",
						"aria-label": `Your own answer to: ${question.question}`,
						placeholder: (question.options?.length ?? 0) > 0 ? "Something else…" : "Your answer…",
					})
					.value(detail.answers.text[question.id] ?? "")
					.on("input", ({ value }) => emit({ kind: "answer-text", id: question.id, value })),
				questionList.length > 1
					? h.button
							.attrs({ type: "button", "data-slot": "inbox-skip-question" })
							.on("click", () => emit({ kind: "answer-text", id: question.id, value: "Skipped" }))
							.children("Skip this question")
					: null,
			),
	);
}

export function otherAnswers<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	busy: boolean,
	emit: Emit<Msg>,
) {
	const { action, item } = detail;
	const { layout, others } = answerPlan(detail);
	if (action?.kind !== "decision" || item === null || detail.previous !== null) return null;
	const answer = (index: number) =>
		h.button
			.key(`answer-${item.itemId}-${item.revision}-${index}`)
			.attrs({ type: "button", "data-slot": "inbox-other", ...(busy ? { disabled: "" } : {}) })
			.on("click", () =>
				emit({ kind: "pick", id: item.itemId, value: String(item.revision), index }),
			)
			.children(action.card.options[index] ?? "");
	if (layout === "buttons") return others.map(answer);
	return others.length === 0
		? null
		: [
				h.button
					.attrs({
						type: "button",
						"data-slot": "inbox-other",
						"aria-expanded": detail.panel === "answers" ? "true" : "false",
					})
					.on("click", () =>
						emit({ kind: "panel", value: detail.panel === "answers" ? "none" : "answers" }),
					)
					.children("Other answers"),
				detail.panel === "answers"
					? h.div
							.attrs({ "data-slot": "inbox-menu", role: "group", "aria-label": "Other answers" })
							.children(others.map(answer))
					: null,
			];
}
