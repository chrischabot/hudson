import {
	amountOf,
	amountText,
	inputText,
	instantFrom,
	numbersFor,
	spanText,
} from "@hudson/ui-logic/comparison";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { InboxDetail, InboxEvent, InboxExchange, InboxScenario } from "./model.ts";
import { untried } from "./model.ts";

const Entries = Schema.Struct({
	entries: Schema.Array(
		Schema.Struct({
			id: Schema.Int,
			kind: Schema.String,
			createdMs: Schema.Finite,
			payload: Schema.Record(Schema.String, Schema.Unknown),
		}),
	),
});
const About = Schema.Struct({
	about: Schema.Struct({
		itemId: Schema.String,
		revision: Schema.Int,
		asked: Schema.String,
	}),
});

export const seatOf = ({ action, item }: InboxDetail): string | null =>
	action?.kind === "decision" ? action.seat.thread : (item?.actor.threadId ?? null);

// invariant(mission-control-16): an answer is shown beside the question that prompted it only when that message names this exact ask, and it says so when the ask has changed since.
export function exchangeIn(raw: unknown, detail: InboxDetail): readonly InboxExchange[] {
	const page = Option.getOrUndefined(Schema.decodeUnknownOption(Entries)(raw));
	const found: { -readonly [K in keyof InboxExchange]: InboxExchange[K] }[] = [];
	let open: (typeof found)[number] | undefined;
	for (const { createdMs, id, kind, payload } of page?.entries ?? []) {
		if (kind === "user") {
			const about = Option.getOrUndefined(Schema.decodeUnknownOption(About)(payload.data))?.about;
			open =
				about?.itemId === detail.itemId
					? {
							key: String(id),
							asked: about.asked,
							answer: null,
							at: createdMs,
							earlier: about.revision < (detail.item?.revision ?? 0),
						}
					: undefined;
			if (open) found.push(open);
		}
		if (kind !== "assistant" || open === undefined) continue;
		const text = typeof payload.text === "string" ? payload.text.trim() : "";
		if (text !== "" && text !== "NO_REPLY") open.answer = text;
	}
	return found.slice(-6);
}

export function explored(detail: InboxDetail, event: InboxEvent): InboxScenario | undefined {
	const revision = detail.item?.revision ?? 0;
	const { scenario } = detail;
	switch (event.kind) {
		case "try": {
			if (!event.id) return undefined;
			const value = event.value?.trim() === "" ? null : Number(event.value);
			if (value !== null && !Number.isFinite(value)) return undefined;
			return { ...scenario, revision, numbers: { ...scenario.numbers, [event.id]: value } };
		}
		case "try-time": {
			const { value = "" } = event;
			const from = value.startsWith("@")
				? Number(value.slice(1))
				: instantFrom(value, event.id ?? "UTC");
			return from === null
				? undefined
				: { ...scenario, revision, time: { from, until: from + (event.index ?? 60) * 60_000 } };
		}
		case "detach":
			return event.id
				? { ...scenario, detached: [...new Set([...scenario.detached, event.id])] }
				: undefined;
		case "try-reset":
			return { ...untried(revision), detached: scenario.detached };
		default:
			return undefined;
	}
}

export function scenarioWords({ action, choice, proposal, scenario }: InboxDetail): string {
	const view = proposal?.view;
	const words: string[] = [];
	if (action?.kind === "decision" && choice !== null && action.card.options[choice])
		words.push(`Looking at “${action.card.options[choice]}”.`);
	if (view?.kind === "amount" && Object.keys(scenario.numbers).length > 0) {
		const lead = action?.kind === "decision" ? action.recommended : null;
		const mine = {
			...numbersFor(view, lead ?? view.plans[0]?.option ?? null),
			...scenario.numbers,
		};
		const changed = view.inputs
			.filter((input) => input.id in scenario.numbers)
			.map((input) => `${input.label} ${inputText(input, mine[input.id] ?? null, view.currency)}`);
		words.push(`With ${changed.join(", ")}: ${amountText(view, amountOf(view, mine))}.`);
	}
	if (view?.kind === "schedule" && scenario.time)
		words.push(`If it ran ${spanText(scenario.time, view.zones[0] ?? "UTC")}.`);
	return words.join(" ");
}
