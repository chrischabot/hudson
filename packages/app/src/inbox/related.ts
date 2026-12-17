import type * as Html from "@effect/ui/html/Html";
import type { InboxDetail } from "./model.ts";
import type { Emit } from "./rows.ts";

type Related = NonNullable<InboxDetail["proposal"]>["related"][number];

export const relatedTo = ({ proposal, scenario }: InboxDetail): readonly Related[] =>
	(proposal?.related ?? []).filter(
		({ itemId, state }) => state !== "gone" && !scenario.detached.includes(itemId),
	);

const place = ({ answer, first, reason, state }: Related) =>
	state === "settled"
		? [answer ? `Decided: ${answer}` : "No longer needed", reason].join(". ")
		: state === "confirming"
			? `Approved, not confirmed yet. ${reason}`
			: first
				? `Comes first. ${reason}`
				: reason;

export function relatedView<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const related = relatedTo(detail);
	if (related.length === 0) return null;
	return h.section
		.attrs({ "data-slot": "inbox-related", "aria-labelledby": "inbox-related-title" })
		.children(
			h.h3.attr("id", "inbox-related-title").children("Goes with this"),
			h.ul.children(
				related.map((entry) =>
					h.li
						.key(entry.itemId)
						.attr("data-state", entry.state)
						.children(
							h.button
								.attrs({ type: "button", "data-slot": "inbox-related-open" })
								.on("click", () => emit({ kind: "open", id: entry.itemId }))
								.children(h.strong.children(entry.title), h.small.children(place(entry))),
							h.button
								.attrs({
									type: "button",
									"data-slot": "inbox-link",
									"aria-label": `“${entry.title}” isn’t related`,
								})
								.on("click", () => emit({ kind: "detach", id: entry.itemId }))
								.children("Not related"),
						),
				),
			),
		);
}

export function exchangeView<Msg>(h: Html.H<Msg>, { exchange, item }: InboxDetail) {
	if (exchange.length === 0 || item === null) return null;
	return h.ol.attrs({ "data-slot": "inbox-exchange", "aria-label": "What you asked" }).children(
		exchange.map((entry) =>
			h.li
				.key(entry.key)
				.attr("data-earlier", entry.earlier ? "true" : "false")
				.children(
					h.p.attr("data-who", "you").children(entry.asked),
					entry.answer === null
						? h.p
								.attrs({ "data-who": "waiting", role: "status" })
								.children(`${item.actor.name} is thinking…`)
						: h.p.attr("data-who", "them").children(entry.answer),
					entry.earlier
						? h.small.children("This was about an earlier version of the question.")
						: null,
				),
		),
	);
}
