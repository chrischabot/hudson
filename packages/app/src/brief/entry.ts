import type * as Html from "@effect/ui/html/Html";
import type { Development, ShownPicture } from "@hudson/protocol/ssp/inbox";
import { type IconName, renderIcon } from "@hudson/ui";
import { clockLabel } from "@hudson/ui-logic/inbox";
import { evidenceRow } from "../inbox/evidence.ts";
import type { Emit } from "../inbox/rows.ts";
import { glyph } from "../review/glyphs.ts";
import { briefHref, pictureAddress, said } from "./model.ts";

export const link = <Msg>(
	h: Html.H<Msg>,
	options: {
		readonly id: string;
		readonly onPress: Msg;
		readonly icon?: IconName;
		readonly children: string;
		readonly expanded?: boolean;
		readonly label?: string;
		readonly quiet?: boolean;
	},
) =>
	h.button
		.key(options.id)
		.attrs({
			type: "button",
			"data-slot": "brief-link",
			"data-brief-id": options.id,
			...(options.quiet ? { "data-quiet": "true" } : {}),
			...(options.label ? { "aria-label": options.label } : {}),
			...(options.expanded === undefined
				? {}
				: { "aria-expanded": options.expanded ? "true" : "false" }),
		})
		.on("click", () => options.onPress)
		.children(
			options.icon ? renderIcon(h, options.icon, { size: 15 }) : null,
			h.span.children(options.children),
		);

export function pictureLink<Msg>(
	h: Html.H<Msg>,
	picture: ShownPicture,
	id: string,
	emit: Emit<Msg>,
) {
	const address = pictureAddress(picture);
	return address === null
		? null
		: h.button
				.key(id)
				.attrs({
					type: "button",
					"data-slot": "brief-link",
					"data-brief-id": id,
					"aria-label": `${picture.kind === "walk" ? "Watch" : "See"} ${picture.label}`,
				})
				.on("click", () => emit({ kind: "review", id: "open", value: address }))
				.children(
					picture.kind === "walk"
						? h.span.attrs({ "data-slot": "brief-play", "aria-hidden": "true" })
						: glyph(h, "window", 15),
					h.span.children(picture.label),
				);
}

export function developmentView<Msg>(
	h: Html.H<Msg>,
	entry: Development,
	options: {
		readonly emit: Emit<Msg>;
		readonly nowMs: number;
		readonly expanded: boolean;
		readonly onWhy?: Msg;
		readonly here?: string | null;
		readonly since?: string | null;
	},
) {
	const { emit, expanded, here = null, nowMs, onWhy, since = null } = options;
	const { by, corrects, developmentId: id, evidence, place } = entry;
	const [ask] = entry.asks;
	const more = Boolean(entry.detail || entry.doubt || evidence.length > 0);
	return h.article
		.key(id)
		.attrs({ "data-slot": "brief-entry", "data-kind": entry.kind })
		.children(
			h.p.children(
				by && entry.kind === "idea" ? h.strong.children(`${by.name}’s idea: `) : null,
				said(entry),
			),
			corrects === null
				? null
				: h.p.attr("data-slot", "brief-before").children("Before: ", h.s.children(corrects)),
			h.div.attr("data-slot", "brief-actions").children(
				entry.show ? pictureLink(h, entry.show, `${id}/show`, emit) : null,
				place !== null && place.placeId !== here
					? link(h, {
							id: `${id}/place`,
							onPress: emit({
								kind: "brief",
								id: "go",
								value: briefHref({ scope: entry.scope, placeId: place.placeId, since }),
							}),
							icon: "arrow-right",
							children: place.path.at(-1) ?? "",
							label: `Explore ${place.path.at(-1)}`,
						})
					: null,
				ask === undefined
					? null
					: link(h, {
							id: `${id}/ask`,
							onPress: emit({ kind: "open", id: ask }),
							children: "Open the question",
						}),
				more
					? link(h, {
							id,
							onPress: onWhy ?? emit({ kind: "brief", id: "expand", value: id }),
							...(onWhy === undefined ? { expanded } : {}),
							children: "How we know",
							quiet: true,
						})
					: null,
				h.time
					.attr("datetime", new Date(entry.occurredAt).toISOString())
					.children(clockLabel(entry.occurredAt, nowMs)),
			),
			more && expanded
				? h.div
						.attr("data-slot", "brief-basis")
						.children(
							entry.detail ? h.p.children(entry.detail) : null,
							entry.doubt ? h.p.children(h.strong.children("But "), entry.doubt) : null,
							evidence.length > 0
								? h.ul
										.attr("data-slot", "inbox-evidence")
										.children(evidence.map((proof) => evidenceRow(h, proof, nowMs)))
								: null,
						)
				: null,
		);
}
