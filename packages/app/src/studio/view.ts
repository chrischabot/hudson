import type * as Html from "@effect/ui/html/Html";
import { renderIcon } from "@hudson/ui";
import { briefHref, PICTURE } from "../brief/model.ts";
import { type Emit, iconButton } from "../inbox/rows.ts";
import { glyph } from "../review/glyphs.ts";
import { PreviewFrameMount, PreviewStageMount } from "../review/link.ts";
import { encodeReview } from "../review/model.ts";
import { creativeCanvasBar } from "./creative-canvas.ts";
import {
	type BoardView,
	frameKey,
	linesOn,
	notesOn,
	type PictureMark,
	pathOf,
	picturesOn,
	SHARE,
} from "./model.ts";

type Act<Msg> = (id: string, value?: string) => Msg;

const button = <Msg>(
	h: Html.H<Msg>,
	label: string,
	onPress: Msg,
	more: Readonly<Record<string, string>> = {},
) =>
	h.button
		.attrs({ type: "button", "data-slot": "brief-link", ...more })
		.on("click", () => onPress)
		.children(label);

function composer<Msg>(h: Html.H<Msg>, board: BoardView, act: Act<Msg>) {
	const { details, draft } = board;
	if (draft === null) return null;
	const chosen = details.findIndex(({ label }) => label === draft.detail);
	return h.form
		.attrs({ "data-slot": "board-composer", "aria-label": "Add a note" })
		.on("submit", () => act("note-save"), { preventDefault: true })
		.children(
			h.textarea
				.attrs({ rows: "2", "aria-label": "Your note", "data-board-focus": "note" })
				.value(draft.text)
				.on("input", ({ value }) => act("note-text", value)),
			h.div.children(
				details.length > 0
					? h.select
							.attr("aria-label", "Where")
							.value(String(chosen))
							.on("change", ({ value }) => act("note-where", value))
							.children(
								h.option
									.attr("value", "-1")
									.children(draft.spot ? "Where I pointed" : "The whole picture"),
								details.map(({ label }, index) =>
									h.option.key(`${label}-${index}`).attr("value", String(index)).children(label),
								),
							)
					: h.span.children(draft.detail),
				button(h, "Cancel", act("note-cancel"), { "data-quiet": "true" }),
				h.button.attrs({ type: "submit", "data-slot": "inbox-send" }).children("Add"),
			),
		);
}

function tile<Msg>(
	h: Html.H<Msg>,
	board: BoardView,
	mark: PictureMark,
	index: number,
	act: Act<Msg>,
	emit: Emit<Msg>,
) {
	const { draft, sitting, tool } = board;
	const { artifact, body, markId } = mark;
	const poster = board.posters[body.digest];
	const notes = notesOn(sitting, markId);
	const lines = linesOn(sitting, markId);
	const them = sitting.who.name;
	return h.li
		.key(markId)
		.attrs({ "data-slot": "board-tile", "data-kind": body.picture })
		.children(
			h.div
				.attrs({
					"data-slot": "board-stage",
					"data-device": "desktop",
					"data-actual": "false",
				})
				.onMount(PreviewStageMount({}))
				.children(
					poster
						? h.iframe
								.key(poster)
								.attrs({
									src: poster,
									title: body.label,
									sandbox: "allow-scripts",
									referrerpolicy: "no-referrer",
									"data-slot": "review-frame",
									tabindex: "-1",
								})
								.onMount(PreviewFrameMount({ key: frameKey(markId) }))
						: null,
					h.div
						.attrs({ "data-slot": "board-ink", "data-board-tile": markId, "data-tool": tool })
						.children(
							h.svg
								.attrs({
									viewBox: `0 0 ${SHARE} ${SHARE}`,
									preserveAspectRatio: "none",
									"aria-hidden": "true",
								})
								.children(
									lines.map((line) =>
										h.path.key(line.markId).attrs({
											d: pathOf(line.body.points),
											"data-mine": line.mine ? "true" : "false",
										}),
									),
									h.path.attrs({ "data-live": "", "data-mine": "true", d: "" }),
								),
							notes.map(({ body: note, markId: id, mine: own }, at) =>
								note.spot === null
									? null
									: h.span
											.key(id)
											.attrs({
												"data-slot": "board-pin",
												"data-mine": own ? "true" : "false",
												"aria-hidden": "true",
											})
											.style({
												left: `${note.spot.x / 100}%`,
												top: `${note.spot.y / 100}%`,
											})
											.children(String(at + 1)),
							),
						),
				),
			h.header.children(
				h.div.children(
					h.strong
						.attrs({ tabindex: "-1", "data-board-focus": `tile-${markId}` })
						.children(body.label),
					h.small.children(PICTURE[body.picture]),
				),
				index > 0
					? iconButton(h, {
							icon: "arrow-up",
							label: `Move ${body.label} earlier`,
							onPress: act("earlier", markId),
						})
					: null,
				artifact
					? h.button
							.attrs({
								type: "button",
								"data-slot": "inbox-icon-button",
								"aria-label": `Open ${body.label}`,
								title: "Open",
							})
							.on("click", () =>
								emit({
									kind: "review",
									id: "open",
									value: encodeReview({
										source: artifact.source,
										digest: body.digest,
										view: "full",
										mode: "interact",
										...(body.at === undefined ? {} : { route: `#t=${body.at}` }),
									}),
								}),
							)
							.children(glyph(h, "expand", 16))
					: null,
				iconButton(h, {
					icon: "compose",
					label: `Add a note to ${body.label}`,
					onPress: act("note", markId),
				}),
				iconButton(h, {
					icon: "close",
					label: `Take ${body.label} off the board`,
					onPress: act("remove", markId),
				}),
			),
			draft?.on === markId ? composer(h, board, act) : null,
			notes.length + lines.length === 0
				? null
				: h.ol.attr("aria-label", `Notes on ${body.label}`).children(
						notes.map(({ body: note, markId: id, mine: own }) =>
							h.li.key(id).children(
								h.p.children(note.detail ? h.strong.children(`${note.detail}: `) : null, note.text),
								h.small.children(own ? "You" : them),
								iconButton(h, {
									icon: "close",
									label: `Remove “${note.text.slice(0, 60)}”`,
									onPress: act("remove", id),
								}),
							),
						),
						lines.map(({ markId: id, mine: own }) =>
							h.li
								.key(id)
								.attr("data-line", "true")
								.children(
									h.p.children(own ? "Your line" : `${them}’s line`),
									iconButton(h, {
										icon: "close",
										label: `Remove ${own ? "your" : `${them}’s`} line`,
										onPress: act("remove", id),
									}),
								),
						),
					),
		);
}

function picker<Msg>(h: Html.H<Msg>, board: BoardView, act: Act<Msg>) {
	const shown = new Set(picturesOn(board.sitting).map(({ body }) => body.digest));
	const left = board.sitting.pictures.filter(
		({ artifact, digest }) => artifact !== null && !shown.has(digest),
	);
	return h.div
		.attrs({ "data-slot": "board-picker", role: "group", "aria-label": "Put on the board" })
		.children(
			left.length === 0
				? h.p.attr("data-wide", "").children("Every picture of this place is already here.")
				: left.map(({ digest, label }) =>
						h.button
							.key(digest)
							.attrs({ type: "button", "data-slot": "brief-link" })
							.on("click", () => act("picture", digest))
							.children(glyph(h, "window", 15), h.span.children(label)),
					),
		);
}

function pictures<Msg>(h: Html.H<Msg>, board: BoardView, act: Act<Msg>) {
	const { picturesLeft, who } = board.sitting;
	const them = who.role === "orchestrator" ? "the orchestrator" : who.name;
	if (board.allowing)
		return h.div
			.attrs({ "data-slot": "board-picker", role: "group", "aria-label": "Generated pictures" })
			.children(
				h.p
					.attr("data-wide", "")
					.children(`How many pictures may ${them} generate? Each one uses your ChatGPT plan.`),
				[1, 3, 5].map((count) => button(h, String(count), act("allow", String(count)))),
				picturesLeft > 0 ? button(h, "None", act("allow", "0")) : null,
			);
	return null;
}

function studies<Msg>(h: Html.H<Msg>, { sitting }: BoardView) {
	const open = sitting.studies.filter(({ state }) => state === "drawing");
	const last = sitting.studies.at(-1);
	return [
		...open.map(({ asked, studyId }) =>
			h.p
				.key(studyId)
				.attrs({ role: "status", "data-slot": "board-quiet" })
				.children(`Making a picture: ${asked}`),
		),
		last?.state === "failed"
			? h.p
					.key(last.studyId)
					.attr("data-slot", "board-quiet")
					.children(`This picture couldn’t be made. ${last.detail}`)
			: null,
	];
}

export function boardView<Msg>(h: Html.H<Msg>, board: BoardView, emit: Emit<Msg>) {
	const { message, sitting, tool } = board;
	const { canRedo, canUndo, path, picturesLeft, placeId, scope, who } = sitting;
	const act: Act<Msg> = (id, value) =>
		emit({ kind: "board", id, ...(value === undefined ? {} : { value }) });
	const shown = picturesOn(sitting);
	const loose = notesOn(sitting, null);
	const name = path.at(-1) ?? "";
	const them = who.role === "orchestrator" ? "the orchestrator" : who.name;
	return h.aside.attrs({ "data-slot": "studio-board", "aria-label": `Board for ${name}` }).children(
		h.header.children(
			h.div.children(
				h.h2.children(
					h.button
						.attrs({ type: "button", "aria-label": `Back to ${name}` })
						.on("click", () =>
							emit({ kind: "brief", id: "go", value: briefHref({ scope, placeId }) }),
						)
						.children(name),
				),
				h.p.children(
					who.remembers
						? `You and ${them}. Nothing here changes the work.`
						: `You and Hudson, with the facts about this place but no memory of ${them}’s work. Nothing here changes the work.`,
				),
			),
			h.div.attrs({ role: "group", "aria-label": "Board tools" }).children(
				button(h, "Draw", act("tool", "draw"), {
					"aria-pressed": tool === "draw" ? "true" : "false",
				}),
				button(h, "Point", act("tool", "note"), {
					"aria-pressed": tool === "note" ? "true" : "false",
				}),
				canUndo ? iconButton(h, { icon: "rotate-ccw", label: "Undo", onPress: act("undo") }) : null,
				canRedo ? iconButton(h, { icon: "refresh", label: "Redo", onPress: act("redo") }) : null,
			),
		),
		message ? h.p.attrs({ role: "alert", "data-slot": "board-quiet" }).children(message) : null,
		creativeCanvasBar(h, {
			mode: "board",
			itemCount: shown.length + loose.length,
			statusLabel: picturesLeft > 0 ? `${picturesLeft} left` : undefined,
		}),
		h.ol
			.attrs({ "data-slot": "board-tiles", "aria-label": "On the board" })
			.children(shown.map((mark, index) => tile(h, board, mark, index, act, emit))),
		loose.length > 0
			? h.ul
					.attr("data-slot", "board-loose")
					.children(
						loose.map(({ body, markId, mine }) =>
							h.li
								.key(markId)
								.children(h.p.children(body.text), h.small.children(mine ? "You" : who.name)),
						),
					)
			: null,
		studies(h, board),
		h.footer.children(
			h.button
				.attrs({
					type: "button",
					"data-slot": "brief-link",
					"aria-expanded": board.adding ? "true" : "false",
				})
				.on("click", () => act("adding"))
				.children(renderIcon(h, "plus", { size: 15 }), h.span.children("Add a picture")),
			button(
				h,
				picturesLeft > 0
					? `${picturesLeft} generated ${picturesLeft === 1 ? "picture" : "pictures"} allowed`
					: "Allow generated pictures",
				act("allowing"),
				{ "data-quiet": "true", "aria-expanded": board.allowing ? "true" : "false" },
			),
			button(
				h,
				"Change the goal",
				emit({
					kind: "brief",
					id: "go",
					value: briefHref({ scope, placeId, focus: "direct" }),
				}),
				{ "data-quiet": "true" },
			),
			board.adding ? picker(h, board, act) : null,
			pictures(h, board, act),
		),
	);
}
