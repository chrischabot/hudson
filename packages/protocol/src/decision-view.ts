import * as Schema from "effect/Schema";
import { Sha256Digest } from "./executive-connectors.ts";
import { NonNegInt } from "./fields.ts";

export const words = (max: number) =>
	Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(max));
export const asSentence = (label: string, detail: string): string =>
	detail === "" ? label : `${label}${/[.?!…]$/u.test(label) ? "" : "."} ${detail}`;
export const OptionNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31 }));
const Zone = words(64);

const ReleaseView = Schema.Struct({
	kind: Schema.Literal("release"),
	build: Sha256Digest,
	tested: Schema.NullOr(Sha256Digest),
	reach: Schema.Array(
		Schema.Struct({
			option: OptionNumber,
			who: words(160),
			people: Schema.optionalKey(NonNegInt),
		}),
	).check(Schema.isMaxLength(8)),
	back: Schema.NullOr(words(300)),
});

const VersionsView = Schema.Struct({
	kind: Schema.Literal("versions"),
	versions: Schema.Array(
		Schema.Struct({ option: OptionNumber, digest: Sha256Digest, name: words(60) }),
	).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
});

export const AmountInput = Schema.Struct({
	id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u)),
	label: words(80),
	unit: Schema.Literals(["percent", "count", "money"]),
	value: Schema.NullOr(Schema.Finite),
	low: Schema.optionalKey(Schema.Finite),
	high: Schema.optionalKey(Schema.Finite),
	basis: Schema.Literals(["observed", "assumed"]),
	from: Schema.optionalKey(words(160)),
});
export type AmountInput = typeof AmountInput.Type;
const AmountView = Schema.Struct({
	kind: Schema.Literal("amount"),
	result: words(80),
	currency: Schema.NullOr(Schema.Literals(["USD", "EUR", "GBP"])),
	per: Schema.optionalKey(words(24)),
	inputs: Schema.Array(AmountInput).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
	plans: Schema.Array(
		Schema.Struct({
			option: OptionNumber,
			values: Schema.Record(Schema.String, Schema.Finite),
		}),
	).check(Schema.isMaxLength(8)),
});

const ApproachView = Schema.Struct({
	kind: Schema.Literal("approach"),
	rows: Schema.Array(
		Schema.Struct({
			label: words(60),
			cells: Schema.Array(words(200)).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
		}),
	).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});

const ScheduleView = Schema.Struct({
	kind: Schema.Literal("schedule"),
	zones: Schema.Array(Zone).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
	windows: Schema.Array(
		Schema.Struct({ label: words(80), from: NonNegInt, until: NonNegInt }),
	).check(Schema.isMaxLength(12)),
	plans: Schema.Array(
		Schema.Struct({ option: OptionNumber, from: NonNegInt, until: NonNegInt }),
	).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
	quiet: Schema.optionalKey(
		Schema.Struct({
			label: words(160),
			since: NonNegInt,
			until: NonNegInt,
			seen: NonNegInt,
		}),
	),
});

const ChangesView = Schema.Struct({
	kind: Schema.Literal("changes"),
	job: words(128),
});

export const InstructionWords = Schema.Struct({
	words: words(300),
	example: words(300),
	except: words(300),
	until: Schema.NullOr(
		Schema.Union([Schema.Struct({ at: NonNegInt }), Schema.Struct({ mission: words(64) })]),
	),
});
export type InstructionWords = typeof InstructionWords.Type;
const InstructionView = Schema.Struct({
	kind: Schema.Literal("instruction"),
	...InstructionWords.fields,
	untilName: Schema.optionalKey(words(200)),
});

export const DecisionView = Schema.Union([
	ReleaseView,
	VersionsView,
	AmountView,
	ApproachView,
	ScheduleView,
	ChangesView,
	InstructionView,
]);
export type DecisionView = typeof DecisionView.Type;
