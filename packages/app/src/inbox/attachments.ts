import type * as Html from "@effect/ui/html/Html";
import type { ArtifactRef } from "@hudson/protocol/ssp/review";
import { glyph } from "../review/glyphs.ts";
import { encodeReview } from "../review/model.ts";
import { OUTCOME } from "../review/panel-view.ts";
import { sharedComments } from "../shared/attached.ts";
import type { InboxDetail } from "./model.ts";
import type { Emit } from "./rows.ts";

const KINDS: Readonly<Record<ArtifactRef["kind"], string>> = {
	page: "Prototype",
	image: "Image",
	text: "Document",
	file: "File",
};

function openButtons<Msg>(
	h: Html.H<Msg>,
	artifact: ArtifactRef,
	review: string | null,
	emit: Emit<Msg>,
) {
	const open = (view: "side" | "full") =>
		emit({
			kind: "review",
			id: "open",
			value: encodeReview(
				review === null
					? { source: artifact.source, digest: artifact.digest, view, mode: "interact" }
					: {
							source: `shared:${review}:${artifact.source}`,
							digest: "",
							view,
							mode: view === "full" ? "comment" : "interact",
						},
			),
		});
	return (
		[
			["side", "split", `Open ${artifact.title} beside this`],
			["full", "expand", `Open ${artifact.title} in full`],
		] as const
	).map(([view, icon, label]) =>
		h.button
			.key(view)
			.attrs({
				type: "button",
				"data-slot": "inbox-open",
				"data-view": view,
				"aria-label": label,
				title: label,
			})
			.on("click", () => open(view))
			.children(glyph(h, icon, 15)),
	);
}

function heading<Msg>(h: Html.H<Msg>, detail: InboxDetail, artifact: ArtifactRef, emit: Emit<Msg>) {
	const same = artifact.title === detail.item?.subject;
	return h.header.children(
		glyph(h, "window", 16),
		h.strong.children(same ? KINDS[artifact.kind] : artifact.title),
		openButtons(h, artifact, detail.shared?.review ?? null, emit),
	);
}

export function thumbnail<Msg>(
	h: Html.H<Msg>,
	detail: InboxDetail,
	{ digest, title }: ArtifactRef,
) {
	const poster = detail.posters[digest];
	return h.div.attr("data-slot", "inbox-thumb").children(
		poster
			? h.iframe.key(poster).attrs({
					src: poster,
					title: `${title} thumbnail`,
					sandbox: "allow-scripts",
					referrerpolicy: "no-referrer",
					loading: "lazy",
					tabindex: "-1",
					inert: "",
					"aria-hidden": "true",
				})
			: null,
	);
}

export function attachments<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { change } = detail;
	const view = detail.proposal?.view;
	const compared = new Set(
		view?.kind === "versions" ? view.versions.map((version) => version.digest) : [],
	);
	const artifacts = detail.artifacts.filter((artifact) => !compared.has(artifact.digest));
	const [first] = artifacts;
	if (!first) return null;
	if (detail.shared)
		return h.section
			.attrs({ "data-slot": "inbox-changes", "data-shared": "true", "aria-label": first.title })
			.children(heading(h, detail, first, emit), sharedComments(h, detail, emit));
	if (change) {
		const done = change.changes.every((entry) => entry.outcome === "applied");
		return h.section
			.attrs({ "data-slot": "inbox-changes", "aria-label": "Changes you asked for" })
			.children(
				heading(h, detail, first, emit),
				change.output === null ? null : thumbnail(h, detail, first),
				h.ol.children(
					change.changes.map((entry) => {
						const outcome = done || entry.outcome === "pending" ? "" : OUTCOME[entry.outcome];
						return h.li
							.key(entry.noteId)
							.attr("data-outcome", entry.outcome)
							.children(
								h.span
									.attrs({ "data-slot": "inbox-number", "aria-hidden": "true" })
									.children(String(entry.number)),
								h.div.children(
									h.p.children(entry.text),
									h.small.children(
										[outcome, entry.detail || entry.anchor?.label].filter(Boolean).join(" · "),
									),
								),
							);
					}),
				),
			);
	}
	return h.div.attr("data-slot", "inbox-attachments").children(
		artifacts.map((artifact) =>
			h.figure
				.key(artifact.digest)
				.attr("data-slot", "inbox-poster")
				.children(heading(h, detail, artifact, emit), thumbnail(h, detail, artifact)),
		),
	);
}
