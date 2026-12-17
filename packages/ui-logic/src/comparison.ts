import type { AmountInput, DecisionView } from "@hudson/protocol/decision-view";

type View<Kind extends DecisionView["kind"]> = Extract<DecisionView, { readonly kind: Kind }>;
type Numbers = Readonly<Record<string, number | null>>;

export const numbersFor = (view: View<"amount">, option: number | null): Numbers => {
	const plan = view.plans.find((entry) => entry.option === option);
	return Object.fromEntries(
		view.inputs.map((input) => [input.id, plan?.values[input.id] ?? input.value]),
	);
};

interface Amount {
	readonly value: number | null;
	readonly missing: readonly string[];
}

// invariant(mission-control-16): Hudson does the sum. A number nobody supplied makes the result unknown and is never read as zero.
export function amountOf(view: View<"amount">, numbers: Numbers): Amount {
	const missing = view.inputs.filter(({ id }) => {
		const value = numbers[id];
		return value === undefined || value === null || !Number.isFinite(value);
	});
	return missing.length > 0
		? { value: null, missing: missing.map((input) => input.label) }
		: {
				value: view.inputs.reduce(
					(total, { id, unit }) => total * ((numbers[id] ?? 0) / (unit === "percent" ? 100 : 1)),
					1,
				),
				missing: [],
			};
}

const money = (value: number, currency: string | null) =>
	currency === null
		? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
		: value.toLocaleString(undefined, {
				style: "currency",
				currency,
				minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
				maximumFractionDigits: 2,
			});

export const inputText = (
	{ unit }: Pick<AmountInput, "unit">,
	value: number | null,
	currency: string | null,
): string =>
	value === null
		? "Not known"
		: unit === "percent"
			? `${value.toLocaleString()}%`
			: unit === "money"
				? money(value, currency)
				: value.toLocaleString();

export const amountText = (view: View<"amount">, { missing, value }: Amount): string =>
	value === null
		? `Not known without ${missing.map((label) => label.toLowerCase()).join(" and ")}`
		: `${money(value, view.currency)}${view.per ? ` a ${view.per}` : ""}`;

export interface Span {
	readonly from: number;
	readonly until: number;
}

export function uncovered(plan: Span, windows: readonly Span[]): readonly Span[] {
	const gaps: Span[] = [];
	let at = plan.from;
	for (const { from, until } of [...windows].sort((a, b) => a.from - b.from)) {
		if (until <= at) continue;
		if (from >= plan.until) break;
		if (from > at) gaps.push({ from: at, until: from });
		at = Math.max(at, until);
	}
	if (at < plan.until) gaps.push({ from: at, until: plan.until });
	return gaps;
}

type Quiet = "held" | "running" | "unseen";

// invariant(mission-control-16): a clock reaching the end of a quiet period proves nothing. The period holds only once it was watched to the end.
export const quietAt = (
	quiet: NonNullable<View<"schedule">["quiet"]>,
	plan: Pick<Span, "from">,
	nowMs: number,
): Quiet =>
	quiet.seen >= quiet.until && plan.from >= quiet.until
		? "held"
		: nowMs < quiet.until && quiet.seen >= nowMs - 60_000 * 15
			? "running"
			: "unseen";

const HOUR_MS = 3_600_000;

// invariant(mission-control-journeys): when the clocks go back, one hour happens twice. Both read the same on a clock, so the zone’s own name goes with them.
export const twinOf = (at: number, zone: string): number | null =>
	[at + HOUR_MS, at - HOUR_MS].find((other) => wallClock(other, zone) === wallClock(at, zone)) ??
	null;
export const clockIn = (at: number, zone: string): string =>
	new Date(at)
		.toLocaleTimeString(undefined, {
			timeZone: zone,
			hour: "numeric",
			minute: "2-digit",
			timeZoneName: "long",
		})
		.replace("GMT+00:00", "Greenwich Mean Time");

export const spanText = ({ from, until }: Span, zone: string): string => {
	const day = (at: number) =>
		new Date(at).toLocaleDateString(undefined, {
			timeZone: zone,
			weekday: "short",
			day: "numeric",
			month: "short",
		});
	const time = (at: number) =>
		twinOf(at, zone) === null
			? new Date(at).toLocaleTimeString(undefined, {
					timeZone: zone,
					hour: "numeric",
					minute: "2-digit",
				})
			: clockIn(at, zone);
	return day(from) === day(until)
		? `${day(from)}, ${time(from)} to ${time(until)}`
		: `${day(from)}, ${time(from)} to ${day(until)}, ${time(until)}`;
};

export const zoneName = (zone: string): string =>
	(zone.split("/").at(-1) ?? zone).replaceAll("_", " ");

export const wallClock = (at: number, zone: string): string => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(at)
			.map((part) => [part.type, part.value]),
	);
	return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};

export function instantFrom(wall: string, zone: string): number | null {
	const target = Date.parse(`${wall}Z`);
	if (!Number.isFinite(target)) return null;
	for (const near of [-86_400_000, 0, 86_400_000]) {
		const offset = Date.parse(`${wallClock(target + near, zone)}Z`) - (target + near);
		const at = target - Math.round(offset / 60_000) * 60_000;
		if (wallClock(at, zone) === wall) return at;
	}
	const before = target - 86_400_000;
	return (
		target - (Date.parse(`${wallClock(before, zone)}Z`) - Math.floor(before / 60_000) * 60_000)
	);
}
