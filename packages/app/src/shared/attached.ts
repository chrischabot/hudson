import type * as Html from "@effect/ui/html/Html";
import type { InboxDetail } from "../inbox/model.ts";
import type { Emit } from "../inbox/rows.ts";
import { face } from "./face.ts";
import { openComments } from "./words.ts";

export function sharedComments<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { action, shared } = detail;
	if (!shared) return null;
	const open = openComments(shared);
	const answers = shared.positions.filter(({ current }) => current);
	const choosing = action?.kind === "shared" && action.comments.length > 1;
	if (open.length + answers.length === 0) return null;
	return h.ul.attrs({ "data-slot": "shared-attached", "aria-label": "What they said" }).children(
		open.map((comment) => {
			const { anchor, author, body, id, name } = comment;
			const offered = action?.kind === "shared" && action.comments.some((one) => one.id === id);
			const picked = offered && !detail.left.includes(id);
			return h.li.key(id).children(
				face(h, { key: author, name }, 23),
				h.div.children(
					h.small.children(
						h.strong.children(name),
						anchor ? ` commented on ${anchor.label}` : " replied",
					),
					h.p.children(body),
				),
				choosing && offered
					? h.button
							.attrs({
								type: "button",
								role: "checkbox",
								"data-slot": "shared-pick",
								"aria-checked": picked ? "true" : "false",
								"aria-label": `Include “${body}”`,
							})
							.on("click", () => emit({ kind: "shared", id: "leave", value: id }))
					: null,
			);
		}),
		answers.map(({ author, name, option, words }) =>
			h.li
				.key(`answer-${author}`)
				.children(
					face(h, { key: author, name }, 23),
					h.div.children(
						h.small.children(
							h.strong.children(name),
							option === null
								? " didn’t choose"
								: ` chose “${shared.options[option]?.name ?? "another option"}”`,
						),
						words ? h.p.children(words) : null,
					),
				),
		),
	);
}
