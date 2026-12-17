import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { DecisionView } from "@hudson/protocol/decision-view";
import type { ArtifactRef } from "@hudson/protocol/ssp/review";
import { renderIcon } from "@hudson/ui";
import {
	amountOf,
	amountText,
	clockIn,
	inputText,
	numbersFor,
	quietAt,
	type Span,
	spanText,
	twinOf,
	uncovered,
	wallClock,
	zoneName,
} from "@hudson/ui-logic/comparison";
import { encodeReview } from "../review/model.ts";
import { thumbnail } from "./attachments.ts";
import { instructionTerms } from "./instruction.ts";
import { type InboxDetail, tried } from "./model.ts";
import type { Emit } from "./rows.ts";

type Shape<Kind extends DecisionView["kind"]> = Extract<DecisionView, { readonly kind: Kind }>;

function resetButton<Msg>(h: Html.H<Msg>, emit: Emit<Msg>) {
	return h.button
		.attrs({ type: "button", "data-slot": "inbox-link" })
		.on("click", () => emit({ kind: "try-reset" }))
		.children("Reset");
}

function amountTry<Msg>(
	h: Html.H<Msg>,
	{ action, scenario }: InboxDetail,
	view: Shape<"amount">,
	emit: Emit<Msg>,
) {
	const lead = action?.kind === "decision" ? action.recommended : null;
	const mine = {
		...numbersFor(view, lead ?? view.plans[0]?.option ?? null),
		...scenario.numbers,
	};
	const changed = Object.keys(scenario.numbers).length > 0;
	return h.fieldset.attr("data-slot", "inbox-try").children(
		h.legend.children("Try your own numbers"),
		view.inputs.map((input) =>
			h.label.key(input.id).children(
				h.span.children(
					`${input.label}${input.unit === "percent" ? ", %" : input.unit === "money" && view.currency ? `, ${view.currency}` : ""}`,
				),
				h.input
					.attrs({
						type: "number",
						inputmode: "decimal",
						step: "any",
						"data-slot": "inbox-number-input",
						...(input.low === undefined ? {} : { min: String(input.low) }),
						...(input.high === undefined ? {} : { max: String(input.high) }),
					})
					.value(String(mine[input.id] ?? ""))
					.on("input", ({ value }) => emit({ kind: "try", id: input.id, value })),
				h.small.children(input.from ?? (input.basis === "assumed" ? "A guess" : "Measured")),
			),
		),
		h.p.children(
			h.span.children(view.result),
			h.output.attr("aria-live", "polite").children(amountText(view, amountOf(view, mine))),
			changed ? resetButton(h, emit) : null,
		),
	);
}

function amountNote<Msg>(h: Html.H<Msg>, view: Shape<"amount">, option: number) {
	const numbers = numbersFor(view, option);
	return h.p
		.attr("data-slot", "inbox-amount")
		.children(
			h.strong.children(amountText(view, amountOf(view, numbers))),
			h.span.children(
				view.inputs
					.map(
						(input) =>
							`${input.label} ${inputText(input, numbers[input.id] ?? null, view.currency)}`,
					)
					.join(" · "),
			),
		);
}

function coverText(plan: Span, view: Shape<"schedule">, zone: string): string {
	if (view.windows.length === 0) return "";
	const gaps = uncovered(plan, view.windows);
	const names = [
		...new Set(
			view.windows
				.filter((window) => window.from < plan.until && window.until > plan.from)
				.map((window) => window.label),
		),
	];
	const [gap] = gaps;
	return gap === undefined
		? `Covered by ${names.join(" and ")}`
		: names.length === 0
			? "Nobody covers this"
			: `Nobody covers ${spanText(gap, zone).split(", ").at(-1)}`;
}

const scheduleRange = ({ plans, quiet, windows }: Shape<"schedule">, mine: Span | null): Span => {
	const spans: readonly Span[] = [
		...plans,
		...windows,
		...(quiet ? [{ from: quiet.since, until: quiet.until }] : []),
		...(mine ? [mine] : []),
	];
	return {
		from: Math.min(...spans.map((span) => span.from)),
		until: Math.max(...spans.map((span) => span.until)),
	};
};

function track<Msg>(
	h: Html.H<Msg>,
	range: Span,
	bars: readonly (Span & { readonly kind: string })[],
) {
	const share = (at: number) => ((at - range.from) / (range.until - range.from)) * 100;
	return h.div.attrs({ "data-slot": "inbox-track", "aria-hidden": "true" }).children(
		bars.map(({ from, kind, until }, index) =>
			h.span
				.key(`${kind}${index}`)
				.attr("data-bar", kind)
				.style({ left: `${share(from)}%`, width: `${Math.max(0.8, share(until) - share(from))}%` }),
		),
	);
}

function lane<Msg>(h: Html.H<Msg>, detail: InboxDetail, view: Shape<"schedule">, plan: Span) {
	const [zone = "UTC", ...elsewhere] = view.zones;
	const covered = coverText(plan, view, zone);
	return h.div.attr("data-slot", "inbox-lane").children(
		track(h, scheduleRange(view, detail.scenario.time), [
			...view.windows.map((window) => ({ ...window, kind: "window" })),
			{ ...plan, kind: "plan" },
			...(view.windows.length > 0
				? uncovered(plan, view.windows).map((gap) => ({ ...gap, kind: "gap" }))
				: []),
		]),
		h.p.children([spanText(plan, zone), covered].filter(Boolean).join(". ")),
		elsewhere.map((other) =>
			h.p.key(other).children(`${zoneName(other)}: ${spanText(plan, other)}`),
		),
	);
}

function scheduleTry<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	view: Shape<"schedule">,
	nowMs: number,
	emit: Emit<Msg>,
) {
	const { time } = detail.scenario;
	const [zone = "UTC"] = view.zones;
	const [first] = view.plans;
	const length = first ? first.until - first.from : 3_600_000;
	const twin = time ? twinOf(time.from, zone) : null;
	return h.fieldset.attr("data-slot", "inbox-try").children(
		h.legend.children("Try another time"),
		h.label.children(
			h.span.children(zoneName(zone)),
			h.input
				.attrs({ type: "datetime-local", "data-slot": "inbox-number-input" })
				.value(wallClock(time?.from ?? first?.from ?? nowMs, zone))
				.on("change", ({ value }) =>
					emit({ kind: "try-time", id: zone, value, index: Math.round(length / 60_000) }),
				),
		),
		time
			? [
					lane(h, detail, view, time),
					twin === null
						? null
						: h.button
								.attrs({ type: "button", "data-slot": "inbox-link" })
								.on("click", () =>
									emit({
										kind: "try-time",
										id: zone,
										value: `@${twin}`,
										index: Math.round(length / 60_000),
									}),
								)
								.children(`Use ${clockIn(twin, zone)}`),
					resetButton(h, emit),
				]
			: null,
	);
}

function quietLane<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	view: Shape<"schedule">,
	nowMs: number,
) {
	const { quiet } = view;
	if (!quiet) return null;
	const [zone = "UTC"] = view.zones;
	const watched = Math.max(quiet.since, Math.min(quiet.seen, quiet.until, nowMs));
	const [end] = spanText({ from: quiet.until, until: quiet.until }, zone).split(" to ");
	return h.div
		.attr("data-slot", "inbox-lane")
		.children(
			h.strong.children(quiet.label),
			track(h, scheduleRange(view, detail.scenario.time), [
				{ from: quiet.since, until: watched, kind: "seen" },
				...(watched < quiet.until ? [{ from: watched, until: quiet.until, kind: "open" }] : []),
			]),
			h.p.children(
				quietAt(quiet, { from: quiet.until }, nowMs) === "held"
					? `It held. ${spanText({ from: quiet.since, until: quiet.until }, zone)}`
					: `Watched ${spanText({ from: quiet.since, until: watched }, zone)}. It isn’t over until ${end}.`,
			),
		);
}

const artifactOf = (detail: InboxDetail, digest: string): ArtifactRef | undefined =>
	detail.artifacts.find((artifact) => artifact.digest === digest);

export function optionView<Msg>(h: Html.H<Msg>, detail: InboxDetail, option: number) {
	const view = detail.proposal?.view;
	if (view?.kind === "amount")
		return view.plans.some((plan) => plan.option === option) ? amountNote(h, view, option) : null;
	if (view?.kind === "schedule") {
		const plan = view.plans.find((entry) => entry.option === option);
		return plan ? lane(h, detail, view, plan) : null;
	}
	if (view?.kind === "approach")
		return h.dl
			.attr("data-slot", "inbox-aspects")
			.children(
				view.rows.map(({ cells, label }) =>
					h.div.key(label).children(h.dt.children(label), h.dd.children(cells[option] ?? "")),
				),
			);
	if (view?.kind === "release") {
		const people = view.reach.find((entry) => entry.option === option)?.people;
		const count = people?.toLocaleString();
		const said = [
			detail.action?.kind === "decision" ? detail.action.card.options[option] : "",
			detail.proposal?.outcomes.find((entry) => entry.option === option)?.result,
		].join(" ");
		return count === undefined || said.includes(count) ? null : h.p.children(`${count} people`);
	}
	if (view?.kind === "versions") {
		const version = view.versions.find((entry) => entry.option === option);
		const artifact = version && artifactOf(detail, version.digest);
		if (!version) return null;
		return artifact
			? h.div.attr("data-slot", "inbox-version").children(thumbnail(h, detail, artifact))
			: h.p.children("This version can’t be opened.");
	}
	return null;
}

export function comparison<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	nowMs: number,
	emit: Emit<Msg>,
): { readonly above: View.Input<Msg>; readonly below: View.Input<Msg> } {
	const view = detail.proposal?.view ?? null;
	const old =
		tried(detail.scenario) && detail.item && detail.scenario.revision < detail.item.revision
			? h.p
					.attrs({ "data-slot": "inbox-cost", role: "status" })
					.children("The question changed since you tried this. The numbers here are up to date.")
			: null;
	switch (view?.kind) {
		case "amount":
			return { above: null, below: [old, amountTry(h, detail, view, emit)] };
		case "schedule":
			return {
				above: quietLane(h, detail, view, nowMs),
				below: [old, scheduleTry(h, detail, view, nowMs, emit)],
			};
		case "release":
			return {
				above: null,
				below: h.p
					.attr("data-slot", "inbox-cost")
					.children(
						renderIcon(h, view.back === null ? "warning" : "rotate-ccw", { size: 15 }),
						view.back === null ? "Nobody has said how to undo this." : `To undo it: ${view.back}`,
					),
			};
		case "versions": {
			const [left, right] = view.versions;
			const source = (left && artifactOf(detail, left.digest)?.source) ?? "";
			return {
				above: null,
				below:
					left && right && source
						? h.button
								.attrs({ type: "button", "data-slot": "inbox-pill-button" })
								.on("click", () =>
									emit({
										kind: "review",
										id: "open",
										value: encodeReview({
											view: "full",
											mode: "interact",
											digest: right.digest,
											source,
											against: left.digest,
										}),
									}),
								)
								.children("Try them side by side")
						: null,
			};
		}
		case "instruction":
			return { above: instructionTerms(h, view), below: null };
		default:
			return { above: null, below: null };
	}
}
