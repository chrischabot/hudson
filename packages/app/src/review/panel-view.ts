import type * as Html from "@effect/ui/html/Html";
import type { ReviewChange, ReviewJob, ReviewNote } from "@hudson/protocol/ssp/review";
import { renderIcon } from "@hudson/ui";
import { beingWritten } from "../shared/model.ts";
import { sharedActions, sharedAudience, sharedBody } from "../shared/panel.ts";
import { comments } from "../shared/words.ts";
import { glyph } from "./glyphs.ts";
import { earlier, type ReviewEvent, type ReviewViewData, returnedJob, staged } from "./model.ts";

export type ReviewEmit<Msg> = (event: ReviewEvent) => Msg;

const time = (at: number) =>
	new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const countOf = (count: number) => (count === 1 ? "1 change" : `${count} changes`);

export const OUTCOME: Readonly<Record<ReviewChange["outcome"], string>> = {
	pending: "In progress",
	applied: "Done",
	skipped: "Skipped",
	blocked: "Blocked",
	failed: "Didn’t work",
	unreported: "No result reported",
};

const small = <Msg>(
	h: Html.H<Msg>,
	icon: "compose" | "trash" | "check",
	label: string,
	onPress: Msg,
) =>
	h.button
		.attrs({ type: "button", "data-slot": "review-mini", "aria-label": label, title: label })
		.on("click", () => onPress)
		.children(renderIcon(h, icon, { size: 14 }));

function noteCard<Msg>(
	h: Html.H<Msg>,
	note: ReviewNote,
	index: number,
	data: ReviewViewData,
	emit: ReviewEmit<Msg>,
) {
	const lost = note.anchor !== null && data.found[note.noteId] === null;
	return h.li
		.key(note.noteId)
		.attrs({
			"data-slot": "review-note",
			"data-selected": data.selected === note.noteId ? "true" : "false",
		})
		.children(
			h.div
				.attr("data-slot", "review-note-head")
				.children(
					h.span
						.attrs({ "data-slot": "review-number", "aria-hidden": "true" })
						.children(String(index)),
					h.strong.children("You"),
					data.shared
						? h.small.children("Draft")
						: h.time
								.attr("datetime", new Date(note.createdAt).toISOString())
								.children(time(note.createdAt)),
					note.state === "staged"
						? [
								small(h, "compose", "Edit this note", emit({ name: "edit", value: note.noteId })),
								small(h, "trash", "Remove this note", emit({ name: "remove", value: note.noteId })),
							]
						: h.small.children("Sent"),
				),
			h.button
				.attrs({
					type: "button",
					"data-slot": "review-note-text",
					"aria-label": `${note.text}${note.anchor ? `. On ${note.anchor.label}. Show it` : ""}`,
				})
				.on("click", () => emit({ name: "select", value: note.noteId }))
				.children(note.text),
			note.anchor
				? h.small
						.attr("data-slot", "review-on")
						.children(lost ? `${note.anchor.label} · Location changed` : note.anchor.label)
				: null,
		);
}

function changeCard<Msg>(
	h: Html.H<Msg>,
	change: ReviewChange,
	data: ReviewViewData,
	emit: ReviewEmit<Msg>,
) {
	const now = data.found[change.noteId];
	const before = change.anchor?.quote;
	const differs = now !== undefined && now !== before;
	return h.li
		.key(change.noteId)
		.attrs({
			"data-slot": "review-note",
			"data-outcome": change.outcome,
			"data-selected": data.selected === change.noteId ? "true" : "false",
		})
		.children(
			h.div
				.attr("data-slot", "review-note-head")
				.children(
					h.span
						.attrs({ "data-slot": "review-number", "aria-hidden": "true" })
						.children(String(change.number)),
					change.outcome === "applied" ? null : h.strong.children(OUTCOME[change.outcome]),
					change.anchor ? h.small.children(change.anchor.label) : null,
				),
			h.button
				.attrs({
					type: "button",
					"data-slot": "review-note-text",
					"aria-label": `${change.text}. Show it`,
				})
				.on("click", () => emit({ name: "select", value: change.noteId }))
				.children(change.text),
			change.detail && !differs ? h.p.children(change.detail) : null,
			before && differs
				? h.dl
						.attr("data-slot", "review-evidence")
						.children(
							h.dt.children("Before"),
							h.dd.children(before),
							h.dt.children("Now"),
							h.dd.children(
								now === null
									? "Location changed. Compare the two versions."
									: now === before
										? "The text here is the same."
										: now,
							),
						)
				: null,
		);
}

function composer<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const { anchor, text } = data.composer;
	return h.div.attr("data-slot", "review-composer").children(
		anchor
			? h.div.attr("data-slot", "review-chip").children(
					h.span
						.attrs({
							tabindex: "0",
							role: "group",
							"aria-label": `On ${anchor.label}. Use the arrow keys to move it`,
						})
						.children(glyph(h, "spot", 14), anchor.label),
					h.button
						.attrs({ type: "button", "aria-label": "Remove from this spot" })
						.on("click", () => emit({ name: "drop" }))
						.children(renderIcon(h, "close", { size: 12 })),
				)
			: null,
		h.textarea
			.attrs({
				rows: "2",
				"data-review-focus": "composer",
				"aria-label": "Add a comment",
				placeholder: "Add a comment…",
			})
			.value(text)
			.on("input", ({ value }) => emit({ name: "text", value })),
		h.div.attr("data-slot", "review-composer-foot").children(
			h.button
				.attrs({
					type: "button",
					"data-slot": "review-link",
					"aria-expanded": data.targets ? "true" : "false",
				})
				.on("click", () => emit({ name: "aim" }))
				.children("Attach to…"),
			data.targets
				? h.ul
						.attrs({ "data-slot": "review-targets", "aria-label": "Places on this page" })
						.children(
							data.targets.map((spot, index) =>
								h.li.key(`${index}`).children(
									h.button
										.attrs({
											type: "button",
											...(index === 0 ? { "data-review-focus": "target" } : {}),
										})
										.on("click", () => emit({ name: "target", value: String(index) }))
										.children(spot.label),
								),
							),
						)
				: null,
			h.kbd.attr("aria-hidden", "true").children("R"),
			h.button
				.attrs({
					type: "button",
					"data-slot": "review-add",
					"aria-label": "Add this note",
					title: "Add this note",
					...(text.trim() === "" ? { disabled: "" } : {}),
				})
				.on("click", () => emit({ name: "add" }))
				.children(renderIcon(h, "return", { size: 14 })),
		),
	);
}

function sendRow<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const ready = staged(data.notes, data.place.digest).length;
	const busy = data.send !== "idle";
	if (data.unfinished)
		return h.div.attrs({ "data-slot": "review-unfinished", role: "alert" }).children(
			h.p.children("You have a note you haven’t added yet."),
			h.button
				.attrs({ type: "button", "data-slot": "review-link" })
				.on("click", () => emit({ name: "keep-editing" }))
				.children("Keep editing"),
			h.button
				.attrs({ type: "button", "data-slot": "review-link" })
				.on("click", () => emit({ name: "add-send" }))
				.children("Add it and send"),
		);
	if (ready === 0) return null;
	if (data.held !== null) return h.p.attr("data-slot", "review-audience").children(data.held);
	const to =
		data.shared === null
			? `${countOf(ready)} to ${data.team}`
			: `${comments(ready)} to ${data.shared.role === "guest" ? data.shared.view?.owner.name : "everyone"}`;
	return h.div.attr("data-slot", "review-send").children(
		h.button
			.attrs({ type: "button", ...(busy ? { disabled: "" } : {}) })
			.on("click", () => emit({ name: "send" }))
			.children(
				h.span.children(
					data.send === "checking"
						? "Checking whether it was sent…"
						: busy
							? "Sending…"
							: `Send ${to}`,
				),
				h.kbd.attrs({ "data-slot": "review-key", "aria-hidden": "true" }).children("⌘↵"),
			),
	);
}

function verdict<Msg>(h: Html.H<Msg>, job: ReviewJob, emit: ReviewEmit<Msg>) {
	return h.div.attr("data-slot", "review-verdict").children(
		h.button
			.attrs({ type: "button", "data-slot": "review-link" })
			.on("click", () => emit({ name: "compare" }))
			.children("Compare"),
		h.button
			.attrs({ type: "button", "data-slot": "review-accept" })
			.on("click", () => emit({ name: "accept" }))
			.children(
				job.changes.every((change) => change.outcome === "applied")
					? "Looks right"
					: "Keep this version",
			),
	);
}

export function reviewPanel<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const { digest } = data.place;
	const here = data.notes.filter((note) => note.digest === digest);
	const old = earlier(data.notes, digest);
	const job = returnedJob(data);
	const { shared } = data;
	if (shared && !shared.view)
		return h.aside
			.attrs({ "data-slot": "review-panel", "aria-label": "Comments" })
			.children(
				h.p
					.attrs({ "data-slot": "review-quiet", role: "status" })
					.children(shared.state === "loading" ? "Opening…" : ""),
			);
	const said = shared?.view?.comments.filter(({ state }) => state === "submitted").length ?? 0;
	const waiting = here.length + (shared ? beingWritten(shared).length : 0);
	return h.aside.attrs({ "data-slot": "review-panel", "aria-label": "Comments" }).children(
		h.header.children(
			h.h2.children(job ? "What changed" : "Comments"),
			h.span.children(
				shared
					? [said || "", waiting > 0 ? `${waiting} not sent` : ""].filter(Boolean).join(" · ")
					: job || here.length === 0
						? ""
						: String(here.length),
			),
			shared
				? null
				: h.small
						.attr("data-slot", "review-private")
						.children(renderIcon(h, "lock", { size: 12 }), "Only you"),
		),
		h.div.attr("data-slot", "review-scroll").children(
			sharedBody(h, data, emit),
			job
				? h.ul
						.attr("aria-label", "Changes you asked for")
						.children(job.changes.map((change) => changeCard(h, change, data, emit)))
				: null,
			(job?.checks ?? []).map((check, index) =>
				h.p
					.key(`check-${index}`)
					.attr("data-slot", "review-check")
					.children(
						renderIcon(h, check.finished ? "check-circle" : "warning", { size: 15 }),
						check.summary || "Another agent checked this version.",
					),
			),
			job && here.length > 0 ? h.h3.children("New notes") : null,
			old.length > 0
				? h.section.attr("data-slot", "review-earlier").children(
						h.p.children(
							`${old.length === 1 ? "1 note" : `${old.length} notes`} from an earlier version.`,
						),
						old.map((note) =>
							h.div.key(note.noteId).children(
								h.span.children(note.text),
								h.button
									.attrs({ type: "button", "data-slot": "review-link" })
									.on("click", () => emit({ name: "bring", value: note.noteId }))
									.children("Use here"),
							),
						),
					)
				: null,
			here.length > 0
				? h.ul
						.attr("aria-label", "Your notes")
						.children(here.map((note, index) => noteCard(h, note, index + 1, data, emit)))
				: null,
		),
		h.footer.children(
			sharedAudience(h, data, emit),
			shared?.view?.open === false ? null : composer(h, data, emit),
			data.message
				? h.p.attrs({ "data-slot": "review-message", role: "status" }).children(data.message)
				: null,
			job?.state === "returned" && staged(data.notes, digest).length === 0
				? verdict(h, job, emit)
				: shared?.sending
					? null
					: sendRow(h, data, emit),
			staged(data.notes, digest).length > 0 && !shared?.sending
				? null
				: sharedActions(h, data, emit),
		),
	);
}
