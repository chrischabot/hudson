import * as Schema from "effect/Schema";
import { DecisionView, OptionNumber, words } from "./decision-view.ts";
import { Sha256Digest } from "./executive-connectors.ts";

const DecisionProof = Schema.Struct({
	label: words(160),
	detail: Schema.optionalKey(words(600)),
	outcome: Schema.Literals(["passed", "failed", "missing", "reported"]),
	observedAtMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	artifact: Schema.optionalKey(Sha256Digest),
});

const SourceRef = words(200);
const Outcome = Schema.Struct({
	option: OptionNumber,
	result: words(300),
	risk: Schema.optionalKey(words(300)),
	needs: Schema.optionalKey(Schema.Array(SourceRef).check(Schema.isMaxLength(6))),
});
const Related = Schema.Struct({
	decision: words(128),
	reason: words(200),
	first: Schema.Boolean,
	was: Schema.String,
});

export const DecisionCard = Schema.Struct({
	title: Schema.optionalKey(words(80)),
	context: Schema.optionalKey(Schema.Array(words(1200)).check(Schema.isMaxLength(6))),
	evidence: Schema.optionalKey(Schema.Array(DecisionProof).check(Schema.isMaxLength(12))),
	why: Schema.optionalKey(words(600)),
	doubt: Schema.optionalKey(words(600)),
	waiting: Schema.optionalKey(words(400)),
	outcomes: Schema.optionalKey(Schema.Array(Outcome).check(Schema.isMaxLength(8))),
	sources: Schema.optionalKey(Schema.Array(SourceRef).check(Schema.isMaxLength(12))),
	view: Schema.optionalKey(DecisionView),
	related: Schema.optionalKey(Schema.Array(Related).check(Schema.isMaxLength(8))),
});
export type DecisionCard = typeof DecisionCard.Type;
