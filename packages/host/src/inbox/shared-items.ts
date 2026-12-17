import type { SharedReturn } from "@hudson/project/shared-reviews";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import type { GuestReview } from "../shared/guest.ts";
import type { DraftItem, HomeFacts } from "./projection.ts";

const listed = new Intl.ListFormat("en-GB", { type: "conjunction" });
const names = (people: readonly string[]) => listed.format([...new Set(people)]);
const plural = (count: number, one: string) => (count === 1 ? `1 ${one}` : `${count} ${one}s`);
const href = (itemId: string, tab: InboxItem["tab"], source: string) => {
	const query = new URLSearchParams({
		...(tab === "needs_you" ? {} : { tab }),
		item: itemId,
		preview: `full~comment~~${source}`,
	});
	return `/needs-you?${query}`;
};

const base = {
	legacyId: null,
	kind: "review",
	sources: [],
	deadlineAt: null,
	blocks: 0,
	evidence: [],
	sourceHref: null,
	threadId: null,
} as const;

const person = (name: string) =>
	({ kind: "person", name, harness: "person", threadId: null }) as const;
const ranked = (actionable: boolean, since: number) => ({
	actionable,
	optional: false,
	harm: false,
	reviewAssigned: actionable,
	blocks: 0,
	deadlineAt: null,
	waitingSince: since,
});

// invariant(mission-control-04): one review is one row, however many people answer it. Only what somebody sent counts. Words still being written, silence and an opened page never do.
export function sharedReturnItems(home: HomeFacts, hostId: string): readonly DraftItem[] {
	return home.facts.shared.map(({ createdAt, updatedAt, view }: SharedReturn): DraftItem => {
		const shown = [view.digest, ...view.options.flatMap(({ digest }) => digest ?? [])];
		const theirs = view.comments.filter(({ author }) => author !== view.owner.key);
		const open = theirs.filter(
			({ answers, digest, state }) =>
				state === "submitted" && answers === null && shown.includes(digest),
		);
		const spots = Map.groupBy(
			open.filter(({ anchor }) => anchor !== null),
			({ anchor, digest }) => `${digest} ${anchor?.route} ${anchor?.target || anchor?.label}`,
		);
		const shared = [...spots.values()].find(
			(group) => new Set(group.map(({ author }) => author)).size > 1,
		);
		const ready =
			shared || open.some(({ digest }) => digest !== view.digest)
				? []
				: open.filter(({ anchor }) => anchor !== null);
		const waiting = view.people.filter(({ state }) => state !== "answered");
		const replied = view.people.length - waiting.length;
		const chosen = view.choice?.current ? view.options[view.choice.option] : undefined;
		const votes = view.positions.filter(({ current }) => current);
		const picks = new Set(votes.flatMap(({ option }) => option ?? []));
		const undecided =
			votes.length > 0 && chosen === undefined && (waiting.length === 0 || picks.size > 1);
		const asks = view.open && (open.length > 0 || undecided);
		const tab = asks ? "needs_you" : view.open && waiting.length > 0 ? "in_progress" : "closed";
		const last = [...open, ...votes].sort((a, b) => b.at - a.at)[0];
		const [only] = picks;
		const ask =
			open.length > 0
				? shared
					? `${names(shared.map(({ name }) => name))} both commented on ${shared[0]?.anchor?.label}. Take a look?`
					: `${names(open.map(({ name }) => name))} left ${plural(open.length, "comment")}.${ready.length > 0 ? ` Apply ${ready.length === 1 ? "it" : "them"}?` : ""}`
				: undecided
					? picks.size > 1
						? `${names(votes.map(({ name }) => name))} see this differently.`
						: only === undefined
							? `${names(votes.map(({ name }) => name))} replied without choosing.`
							: `Everyone who answered chose “${view.options[only]?.name}”.`
					: chosen
						? `You chose “${chosen.name}”.`
						: tab === "in_progress"
							? `Waiting for ${names(waiting.map(({ name }) => name))}.`
							: "Everything they sent is settled.";
		const status =
			tab === "closed"
				? view.open
					? "Settled"
					: "You closed this review"
				: waiting.length === 0
					? "Everyone replied"
					: `${replied} of ${view.people.length} replied`;
		const itemId = `shared:${home.scope}/${view.review}`;
		return {
			...base,
			itemId,
			revision: updatedAt,
			tab,
			actor: person(last?.name ?? view.people[0]?.name ?? "Your reviewers"),
			subject: view.title,
			ask,
			status,
			scope: home.scope as InboxItem["scope"],
			projectId: home.projectId as InboxItem["projectId"],
			projectName: home.projectId === null ? null : home.facts.name,
			hostId: hostId as InboxItem["hostId"],
			readyAt: last?.at ?? createdAt,
			updatedAt,
			disposition: tab === "closed" ? status : null,
			rank: ranked(asks, last?.at ?? createdAt),
			body: asks && waiting.length > 0 ? [`Waiting for ${names(waiting.map((p) => p.name))}.`] : [],
			shared: view,
			artifacts: [view.digest],
			action:
				ready.length > 0 && asks
					? {
							kind: "shared",
							scope: home.scope as Extract<DraftItem["action"], { kind: "shared" }>["scope"],
							review: view.review,
							digest: view.digest,
							comments: ready.map(({ id, revision }) => ({ id, revision })),
						}
					: {
							kind: "open",
							href: href(itemId, tab, `shared:${view.review}:${home.scope}`),
							label: open.length > 0 ? "Read the comments" : "Open the review",
						},
		};
	});
}

export function sharedAskItems(
	reviews: readonly GuestReview[],
	hostId: string,
	now: number,
): readonly DraftItem[] {
	return reviews.flatMap((record): DraftItem[] => {
		const { answered, at, digest, issuer, people, problem, question, state, title } = record;
		if (state === "removed" || (state === "invited" && record.expiresMs <= now)) return [];
		const again = state === "answered" && digest !== answered;
		const asks = state === "invited" || state === "opened" || again;
		const tab = asks ? "needs_you" : "closed";
		const itemId = `shared-in:${record.review}`;
		const status = asks
			? again
				? "New version"
				: `${issuer.name} asked you`
			: state === "closed"
				? `${issuer.name} closed this review`
				: `Sent to ${issuer.name}`;
		return [
			{
				...base,
				itemId,
				revision: record.updated,
				tab,
				actor: person(issuer.name),
				subject: title,
				ask: again ? `${issuer.name} made a new version. Take another look?` : question,
				status,
				scope: null,
				projectId: null,
				projectName: null,
				hostId: hostId as InboxItem["hostId"],
				readyAt: again ? record.updated : at,
				updatedAt: record.updated,
				disposition: asks ? null : status,
				rank: ranked(asks, again ? record.updated : at),
				body: [
					...(problem === null ? [] : [problem]),
					...(asks && people.length > 0 ? [`${names(people)} can see what you write there.`] : []),
				],
				action: {
					kind: "open",
					href: href(itemId, tab, `shared:${record.review}`),
					label: asks ? "Open it" : "Open it again",
				},
			},
		];
	});
}
