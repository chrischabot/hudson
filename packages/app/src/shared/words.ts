import type { SharedComment, SharedView } from "@hudson/protocol/shared-ops";

const listed = new Intl.ListFormat("en-GB", { type: "conjunction" });
export const named = (names: readonly string[]) => listed.format([...new Set(names)]);
export const comments = (count: number) => (count === 1 ? "1 comment" : `${count} comments`);

const pagesOf = ({ digest, options }: SharedView) => [
	digest,
	...options.flatMap((option) => option.digest ?? []),
];
export const openComments = (view: SharedView): readonly SharedComment[] =>
	view.comments.filter(
		({ answers, author, digest, state }) =>
			state === "submitted" &&
			answers === null &&
			author !== view.owner.key &&
			pagesOf(view).includes(digest),
	);

// invariant(mission-control-04): two people who wrote about the same spot may want opposite things. Neither is chosen for the owner, so both start unselected.
export const sameSpot = (open: readonly SharedComment[]): ReadonlySet<string> => {
	const spots = Map.groupBy(
		open.filter(({ anchor }) => anchor !== null),
		({ anchor, digest }) => `${digest} ${anchor?.route} ${anchor?.target || anchor?.label}`,
	);
	return new Set(
		[...spots.values()]
			.filter((group) => new Set(group.map(({ author }) => author)).size > 1)
			.flatMap((group) => group.map(({ id }) => id)),
	);
};

const HUES = [24, 154, 276, 214, 336, 48, 190, 300] as const;
const given = new Map<string, number>();
export const hueOf = (key: string): number => {
	const hue = given.get(key) ?? HUES[given.size % HUES.length] ?? 24;
	given.set(key, hue);
	return hue;
};
