import type * as Html from "@effect/ui/html/Html";
import type { InstructionWords } from "@hudson/protocol/decision-view";
import type { InboxDetail } from "./model.ts";
import type { Emit } from "./rows.ts";

type Terms = InstructionWords & { readonly untilName?: string | null };

const day = (at: number) =>
	new Date(at).toLocaleString(undefined, {
		weekday: "long",
		day: "numeric",
		month: "long",
		hour: "numeric",
		minute: "2-digit",
	});

const endsWhen = ({ until, untilName }: Terms): string | null =>
	until === null
		? null
		: "at" in until
			? day(until.at)
			: untilName
				? `“${untilName}” is finished`
				: "the work it is for is finished";

export function instructionTerms<Msg>(h: Html.H<Msg>, terms: Terms) {
	const ends = endsWhen(terms);
	const rows = [
		["From now on", terms.words],
		["For example", terms.example],
		["Still ask when", terms.except],
		...(ends ? ([["Until", ends]] as const) : []),
	] as const;
	return h.dl
		.attr("data-slot", "inbox-terms")
		.children(
			rows.map(([label, value]) =>
				h.div.key(label).children(h.dt.children(label), h.dd.children(value)),
			),
		);
}

// invariant(mission-control-16): a question the owner never saw shows which of their instructions settled it and why, with the way to take it back in the same place.
export function settledView<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { instruction, item } = detail;
	if (instruction === null || item === null) return null;
	const { active, because, instructionId, refused, words } = instruction;
	const press = (label: string, id: string, value: string) =>
		h.button
			.key(id)
			.attrs({ type: "button", "data-slot": "inbox-pill-button" })
			.on("click", () => emit({ kind: "instruction", id, value }))
			.children(label);
	return h.div
		.attrs({ "data-slot": "inbox-settled-by", role: "group", "aria-label": "Your instruction" })
		.children(
			h.p.children(h.strong.children(words)),
			h.p.children(because),
			h.div.children(
				refused ? null : press("Ask me this one", "refuse", item.itemId),
				active ? press("End this instruction", "end", instructionId) : null,
			),
		);
}
