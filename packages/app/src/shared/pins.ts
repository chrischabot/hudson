import type { NoteAnchor } from "@hudson/protocol/ssp/review";
import type { ReviewViewData } from "../review/model.ts";

interface SharedPin {
	readonly id: string;
	readonly anchor: NoteAnchor;
	readonly kind: "comment" | "live" | "pointer";
	readonly author: string;
	readonly name: string;
	readonly title: string;
}

export const sharedPins = ({ place, shared }: ReviewViewData): readonly SharedPin[] => {
	if (!shared?.view) return [];
	const pin = (
		kind: SharedPin["kind"],
		id: string,
		author: string,
		name: string,
		title: string,
		anchor: NoteAnchor | null,
		digest: string,
	): readonly SharedPin[] =>
		anchor === null || digest !== place.digest ? [] : [{ id, anchor, kind, author, name, title }];
	return [
		...shared.view.comments
			.filter(({ state }) => state === "submitted")
			.flatMap(({ anchor, author, body, digest, id, name }) =>
				pin("comment", id, author, name, body, anchor, digest),
			),
		...(shared.quiet
			? []
			: shared.live
					.filter(({ mine }) => !mine)
					.flatMap(({ anchor, author, digest, draft, name, text }) =>
						pin("live", `live-${draft}`, author, name, text, anchor, digest),
					)),
		...shared.pointers.flatMap(({ at, author, digest, name }) =>
			pin("pointer", `pointer-${author}`, author, name, "", at, digest),
		),
	];
};
