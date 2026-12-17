import { expect, test } from "bun:test";
import {
	amountOf,
	instantFrom,
	quietAt,
	type Span,
	uncovered,
	wallClock,
} from "@hudson/ui-logic/comparison";
import * as fc from "fast-check";

const span = fc
	.tuple(fc.integer({ min: 0, max: 500 }), fc.integer({ min: 1, max: 200 }))
	.map(([from, length]): Span => ({ from, until: from + length }));

test("invariant: a gap in cover is exactly the time inside the plan that no window reaches", () => {
	fc.assert(
		fc.property(span, fc.array(span, { maxLength: 6 }), (plan, windows) => {
			const gaps = uncovered(plan, windows);
			for (let at = plan.from; at < plan.until; at += 1) {
				const covered = windows.some((window) => window.from <= at && at < window.until);
				expect(gaps.some((gap) => gap.from <= at && at < gap.until)).toBe(!covered);
			}
			expect(gaps.every((gap) => gap.from >= plan.from && gap.until <= plan.until)).toBe(true);
		}),
	);
});

test("invariant: a number nobody supplied makes the amount unknown and never zero", () => {
	const view = {
		kind: "amount",
		result: "Monthly revenue",
		currency: "GBP",
		inputs: ["people", "share", "price"].map((id) => ({
			id,
			label: id,
			unit: id === "share" ? ("percent" as const) : ("count" as const),
			value: null,
			basis: "assumed" as const,
		})),
		plans: [],
	} as const;
	const number = fc.option(fc.double({ min: 0, max: 1e6, noNaN: true }), { nil: null });
	fc.assert(
		fc.property(number, number, number, (people, share, price) => {
			const { missing, value } = amountOf(view, { people, share, price });
			const known = [people, share, price].every((entry) => entry !== null);
			expect(value === null).toBe(!known);
			expect(missing.length > 0).toBe(!known);
		}),
	);
	expect(amountOf(view, { people: 100, share: 10, price: 5 }).value).toBe(50);
	expect(amountOf(view, { people: 100, share: 20, price: 5 }).value).toBe(100);
});

test("invariant: a local time that exists round-trips through its zone, and one the clocks skip moves to the next one that exists", () => {
	const zones = ["Europe/London", "America/New_York", "Asia/Kolkata", "Pacific/Chatham"];
	fc.assert(
		fc.property(
			fc.constantFrom(...zones),
			fc.integer({ min: 1_750_000_000, max: 1_850_000_000 }),
			(zone, seconds) => {
				const wall = wallClock(Math.floor(seconds / 60) * 60_000, zone);
				const at = instantFrom(wall, zone);
				expect(at === null ? null : wallClock(at, zone)).toBe(wall);
			},
		),
	);
	const moved = instantFrom("2027-03-28T01:30", "Europe/London");
	expect(moved === null ? null : wallClock(moved, "Europe/London")).toBe("2027-03-28T02:30");
	expect(instantFrom("not a time", "Europe/London")).toBeNull();
});

test("invariant: a quiet period holds only when it was watched to its end", () => {
	fc.assert(
		fc.property(span, fc.nat(900), fc.nat(900), fc.nat(900), (period, seen, from, now) => {
			const quiet = { label: "Quiet", since: period.from, until: period.until, seen };
			if (quietAt(quiet, { from }, now) !== "held") return;
			expect(seen).toBeGreaterThanOrEqual(period.until);
			expect(from).toBeGreaterThanOrEqual(period.until);
		}),
	);
});
