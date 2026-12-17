import type * as Html from "@effect/ui/html/Html";
import type { InboxMember, Place, ShownPicture } from "@hudson/protocol/ssp/inbox";
import { type Emit, sourceMark } from "../inbox/rows.ts";
import { developmentView, link, pictureLink } from "./entry.ts";
import { askingView, goalView } from "./forms.ts";
import { type BriefView, briefHref, PICTURE } from "./model.ts";

const DOING: Readonly<Record<InboxMember["state"], string>> = {
	waiting: "waiting to start",
	working: "working on it now",
	asking: "waiting for an answer",
	finished: "finished",
	failed: "stopped early",
	stopped: "stopped",
};

function picture<Msg>(h: Html.H<Msg>, shown: ShownPicture, brief: BriefView, emit: Emit<Msg>) {
	const poster = brief.posters[shown.digest];
	const { comparing } = brief;
	const still = shown.kind !== "walk" && shown.artifact !== null;
	return h.figure
		.key(shown.digest)
		.attrs({ "data-slot": "brief-picture", "data-kind": shown.kind })
		.children(
			h.div.attr("data-slot", "inbox-thumb").children(
				poster
					? h.iframe.key(poster).attrs({
							src: poster,
							title: `${shown.label} thumbnail`,
							sandbox: "allow-scripts",
							referrerpolicy: "no-referrer",
							loading: "lazy",
							tabindex: "-1",
							inert: "",
							"aria-hidden": "true",
						})
					: null,
			),
			h.figcaption.children(
				shown.artifact === null
					? h.span.children(`${shown.label} is no longer available.`)
					: pictureLink(h, shown, `picture/${shown.digest}`, emit),
				h.small.children(PICTURE[shown.kind]),
				still
					? link(h, {
							id: `compare/${shown.digest}`,
							onPress: emit({ kind: "brief", id: "compare", value: shown.digest }),
							children:
								comparing === null
									? "Compare"
									: comparing === shown.digest
										? "Choose another"
										: "With this one",
							label: `Compare ${shown.label}`,
							expanded: comparing === shown.digest,
						})
					: null,
			),
		);
}

function person<Msg>(h: Html.H<Msg>, member: InboxMember, emit: Emit<Msg>) {
	const orchestrator = member.role === "orchestrator";
	const name = orchestrator ? "The orchestrator" : member.name;
	return h.li.key(member.threadId).children(
		sourceMark(h, {
			kind: orchestrator ? "orchestrator" : "agent",
			name,
			harness: member.harness,
			threadId: member.threadId,
		}),
		h.span.children(h.strong.children(name), ` · ${DOING[member.state]}`),
		link(h, {
			id: `sit/${member.threadId}`,
			onPress: emit({
				kind: "brief",
				id: "sit",
				value: orchestrator ? "orchestrator" : "contributor",
			}),
			icon: "thread",
			children: "Talk it through",
			label: `Talk it through with ${orchestrator ? "the orchestrator" : member.name}`,
		}),
		member.here
			? link(h, {
					id: `person/${member.threadId}`,
					onPress: emit({ kind: "brief", id: "talk", value: member.threadId }),
					quiet: true,
					children: "See the work",
					label: `See the work of ${orchestrator ? "the orchestrator" : member.name}`,
				})
			: null,
	);
}

export function placeView<Msg>(
	h: Html.H<Msg>,
	place: Place,
	brief: BriefView,
	nowMs: number,
	emit: Emit<Msg>,
) {
	const { contributor, inside, limits = [], orchestrator, setAside = [] } = place;
	const people = [contributor, orchestrator].flatMap((member) => (member ? [member] : []));
	return [
		goalView(h, place, brief.owner, emit),
		place.pictures.length > 0
			? h.div
					.attr("data-slot", "brief-pictures")
					.children(place.pictures.map((shown) => picture(h, shown, brief, emit)))
			: null,
		h.div.attr("data-slot", "brief-entries").children(
			place.developments.map((entry) =>
				developmentView(h, entry, {
					emit,
					nowMs,
					here: place.placeId,
					since: brief.address.since,
					expanded: brief.expanded.includes(entry.developmentId),
				}),
			),
		),
		inside.length === 0
			? null
			: h.section.children(
					h.h2.children("Inside"),
					h.ul.children(
						inside.map((entry) =>
							h.li.key(entry.placeId).children(
								link(h, {
									id: `inside/${entry.placeId}`,
									onPress: emit({
										kind: "brief",
										id: "go",
										value: briefHref({ ...brief.address, placeId: entry.placeId, focus: null }),
									}),
									icon: "arrow-right",
									children: entry.path.at(-1) ?? "",
								}),
							),
						),
					),
				),
		people.length === 0
			? null
			: h.section.children(
					h.h2.children("Who is on it"),
					h.ul.children(people.map((member) => person(h, member, emit))),
				),
		askingView(h, place, brief.owner, nowMs, emit),
		limits.length === 0
			? null
			: h.section.children(
					h.h2.children("Has to stay within"),
					h.ul.children(limits.map((limit) => h.li.key(limit).children(limit))),
				),
		setAside.length === 0
			? null
			: h.section.children(
					h.h2.children("Tried and set aside"),
					h.ul.children(
						setAside.map(({ what, why }) =>
							h.li.key(what).children(h.strong.children(what), h.p.children(why)),
						),
					),
				),
	];
}
