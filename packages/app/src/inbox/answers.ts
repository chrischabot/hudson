import type { InboxAction, InboxFilters } from "@hudson/protocol/ssp/inbox";
import { comments } from "../shared/words.ts";
import { pickedComments, questionsOf } from "./choices.ts";
import type { InboxDetail, InboxEvent } from "./model.ts";

export const submission = (
	action: InboxAction,
	detail: InboxDetail,
	decline: boolean,
): {
	readonly method: string;
	readonly params: Record<string, unknown>;
	readonly words: string;
} | null => {
	if (action.kind === "decision") {
		const index = detail.choice ?? action.recommended;
		const option = index === null ? undefined : action.card.options[index];
		if (index === null || option === undefined) return null;
		return {
			method: "room.answer",
			params: {
				scope: action.scope,
				seat: action.seat,
				thread: action.seat.thread,
				reply: {
					text: option,
					displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
					selectedId: action.card.id,
					optionIndex: index,
				},
			},
			words: option,
		};
	}
	if (action.kind === "review") {
		const { jobId, output, source } = action;
		const verdict = output === null ? "set_aside" : "accepted";
		return {
			method: "review.resolve",
			params: { source, jobId, output, verdict },
			words: verdict === "accepted" ? "Accepted" : "Set aside",
		};
	}
	if (action.kind === "shared") {
		const { digest, review, scope } = action;
		const picked = pickedComments(action, detail);
		return picked.length === 0
			? null
			: {
					method: "shared.apply",
					params: { scope, review, digest, comments: picked, notes: [] },
					words: `Sent ${comments(picked.length)} to your agents`,
				};
	}
	if (action.kind !== "interaction") return null;
	const resolution = decline
		? action.form === "question" || action.form === "plan_review"
			? { kind: action.form, outcome: "declined" }
			: { kind: "approval", decision: "deny" }
		: action.form === "question"
			? {
					kind: "question",
					outcome: "answered",
					answers: Object.fromEntries(
						questionsOf(action).map((q) => {
							const own = detail.answers.text[q.id]?.trim();
							const selected = detail.answers.selected[q.id] ?? [];
							return [
								q.id,
								{
									...(selected.length > 0 ? { selected } : {}),
									...(own ? { text: own } : {}),
								},
							];
						}),
					),
				}
			: action.form === "plan_review"
				? {
						kind: "plan_review",
						outcome: "approve",
						planRevision: action.payload.planRevision,
					}
				: { kind: "approval", decision: "allow_once" };
	return {
		method: "interaction.answer",
		params: {
			threadId: action.threadId,
			interactionId: action.interactionId,
			revision: action.revision,
			resolution,
		},
		words: decline ? "Declined" : action.form === "question" ? "Answer sent" : "Approved",
	};
};

export const toggled = <A>(list: readonly A[] | undefined, value: A): readonly A[] =>
	list?.includes(value) ? list.filter((entry) => entry !== value) : [...(list ?? []), value];
const tidy = (filters: InboxFilters): InboxFilters =>
	Object.fromEntries(
		Object.entries(filters).filter(
			([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
		),
	);

const LIST_FILTERS = ["projects", "actors", "harnesses", "kinds"] as const;

export function filterChange(filters: InboxFilters, name: string, value: string): InboxFilters {
	if (name === "unseen" || name === "snoozed")
		return tidy({ ...filters, [name]: filters[name] === true ? undefined : true });
	if (name === "levels") {
		const level = ([1, 2, 3, 4] as const).find((candidate) => String(candidate) === value);
		return level === undefined
			? filters
			: tidy({ ...filters, levels: toggled(filters.levels, level) });
	}
	const list = LIST_FILTERS.find((candidate) => candidate === name);
	return list === undefined
		? filters
		: tidy({ ...filters, [list]: toggled<string>(filters[list], value) });
}

export function answered(
	{ selected, text }: InboxDetail["answers"],
	{ id = "", index, kind, value = "" }: InboxEvent,
): InboxDetail["answers"] {
	return kind === "answer-text"
		? { selected, text: { ...text, [id]: value } }
		: {
				text,
				selected: { ...selected, [id]: index === 1 ? toggled(selected[id], value) : [value] },
			};
}
