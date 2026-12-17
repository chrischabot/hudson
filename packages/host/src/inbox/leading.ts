import type { HomeDevelopment, HomePlaceRef, readPlace } from "@hudson/project/leading";
import type { otherTeams } from "@hudson/project/owner-asks";
import { Development, type InboxMember, type Place } from "@hudson/protocol/ssp/inbox";
import * as Schema from "effect/Schema";
import type { HomeFacts } from "./projection.ts";
import { decisionItemId, evidenceOf } from "./proposal.ts";

const { unseen: _unseen, ...told } = Development.fields;
export const DraftDevelopment = Schema.Struct(told);
export type DraftDevelopment = typeof DraftDevelopment.Type;
type HomePlace = NonNullable<ReturnType<typeof readPlace>>;

const developmentOf = (
	scope: string,
	projectName: string,
	{ asks, body, corrects, id, place, revision, show, sources, updatedAt }: HomeDevelopment,
): DraftDevelopment => ({
	...body,
	developmentId: `development:${scope}/${id}` as Development["developmentId"],
	revision,
	scope: scope as Development["scope"],
	projectName: projectName as Development["projectName"],
	place: place as Development["place"],
	show,
	evidence: evidenceOf(sources),
	asks: asks.map((ask) => decisionItemId(scope, ask)) as readonly string[] as Development["asks"],
	corrects,
	occurredAt: updatedAt as Development["occurredAt"],
});

export const homeDevelopments = ({ facts, scope }: HomeFacts): readonly DraftDevelopment[] =>
	facts.developments.map((entry) => developmentOf(scope, facts.name, entry));

const worse = ({ measure }: DraftDevelopment) =>
	measure?.before !== undefined &&
	measure.now * measure.before.of < measure.before.now * measure.of;
const ORDER = { progress: 1, learned: 2, idea: 3, outside: 4, gap: 5 } as const;
const weight = (entry: DraftDevelopment) =>
	entry.corrects !== null || worse(entry) ? 0 : ORDER[entry.kind];

// invariant(mission-control-17): a reversal or a result that got worse is told first. The owner never has to find it under good news.
export const byWeight = <A extends DraftDevelopment>(entries: readonly A[]): readonly A[] =>
	entries.toSorted(
		(a, b) =>
			weight(a) - weight(b) ||
			b.occurredAt - a.occurredAt ||
			(a.developmentId < b.developmentId ? -1 : 1),
	);

const refs = (places: readonly HomePlaceRef[]) =>
	places.map((entry) => ({ ...entry })) as Place["inside"];

export function placeView(
	scope: string,
	projectName: string,
	place: HomePlace,
	others: ReturnType<typeof otherTeams>,
	member: (member: NonNullable<HomePlace["orchestrator"]>, name: string | null) => InboxMember,
	seen: (entry: DraftDevelopment) => Development,
): Place {
	const { contributor, developments, inside, orchestrator, path, placeId, purpose } = place;
	return {
		...purpose,
		placeId: placeId as Place["placeId"],
		path: path as Place["path"],
		scope: scope as Place["scope"],
		projectName: projectName as Place["projectName"],
		revision: place.revision as Place["revision"],
		pictures: place.pictures,
		contributor: contributor && member(contributor, contributor.called),
		orchestrator: orchestrator && member(orchestrator, null),
		missionId: place.missionId as Place["missionId"],
		above: refs(place.above),
		inside: refs(inside),
		directions: place.directions.map((entry) => ({ ...entry })) as Place["directions"],
		follows: place.follows.map((entry) => ({ ...entry })) as Place["follows"],
		others: others.map((entry) => ({ ...entry })) as Place["others"],
		developments: byWeight(
			developments.map((entry) => seen(developmentOf(scope, projectName, entry))),
		),
	};
}
