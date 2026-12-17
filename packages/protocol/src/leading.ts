import * as Schema from "effect/Schema";
import { words } from "./decision-view.ts";
import { Sha256Digest } from "./executive-connectors.ts";
import { NonNegInt } from "./fields.ts";
import { ThreadIdString } from "./ids.ts";
import { IntAboveZero } from "./shapes.ts";

const Moment = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 86_400 }));
const Ref = words(200);

export const PictureKind = Schema.Literals(["build", "frame", "walk", "sketch", "generated"]);
export type PictureKind = typeof PictureKind.Type;

export const Picture = Schema.Struct({
	digest: Sha256Digest,
	label: words(80),
	kind: PictureKind,
	at: Schema.optionalKey(Moment),
});

const Share = { now: NonNegInt, of: IntAboveZero };
export const Measure = Schema.Struct({
	...Share,
	label: words(120),
	who: Schema.Literals(["agents", "people", "me"]),
	before: Schema.optionalKey(Schema.Struct(Share)),
	differs: Schema.optionalKey(words(200)),
});
export type Measure = typeof Measure.Type;

const Contributor = Schema.Struct({
	name: words(60),
	thread: Schema.optionalKey(ThreadIdString),
});

const DevelopmentKind = Schema.Literals(["progress", "learned", "idea", "outside", "gap"]);

export const DevelopmentBody = Schema.Struct({
	kind: DevelopmentKind,
	text: words(600),
	detail: Schema.optionalKey(words(1200)),
	doubt: Schema.optionalKey(words(400)),
	by: Schema.optionalKey(Contributor),
	measure: Schema.optionalKey(Measure),
	show: Schema.optionalKey(Picture),
	sources: Schema.optionalKey(Schema.Array(Ref).check(Schema.isMaxLength(8))),
});
export type DevelopmentBody = typeof DevelopmentBody.Type;

export const PlacePath = Schema.Array(words(60)).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(3),
);
export const PlaceBody = Schema.Struct({
	goal: Schema.optionalKey(words(400)),
	limits: Schema.optionalKey(Schema.Array(words(240)).check(Schema.isMaxLength(6))),
	setAside: Schema.optionalKey(
		Schema.Array(Schema.Struct({ what: words(160), why: words(300) })).check(Schema.isMaxLength(6)),
	),
	pictures: Schema.optionalKey(Schema.Array(Picture).check(Schema.isMaxLength(12))),
	mission: Schema.optionalKey(words(26)),
	by: Schema.optionalKey(Contributor),
});
export type PlaceBody = typeof PlaceBody.Type;

const PEOPLE: Readonly<Record<Measure["who"], readonly [string, string]>> = {
	agents: ["agent run", "agent runs"],
	people: ["person", "people"],
	me: ["of your own tries", "of your own tries"],
};

// invariant(mission-control-17): Hudson writes the sentence around a number, so a result always names who took part, how many there were and whether the earlier number can be compared.
export function measured({ before, differs, label, now, of, who }: Measure): string {
	const counted = `${now} of ${of} ${PEOPLE[who][of === 1 ? 0 : 1]} ${label}`;
	if (!before) return `${counted}.`;
	const was = before.of === of ? `${before.now}` : `${before.now} of ${before.of}`;
	if (differs) return `${counted}. It was ${was} before, but ${differs}.`;
	const change = now * before.of - before.now * of;
	return change === 0
		? `${counted}, the same as before.`
		: `${counted}, ${change > 0 ? "up" : "down"} from ${was}.`;
}
