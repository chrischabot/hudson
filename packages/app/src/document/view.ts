import type * as Html from "@effect/ui/html/Html";
import { MarkdownView, resolveCachedMarkdownSnapshot } from "@hudson/elements";
import type {
	DocumentBlock,
	DocumentEdit,
	DocumentPassage,
	DocumentTrial,
	WorkingDocument,
} from "@hudson/protocol/ssp/document";
import type { ThemeMode } from "@hudson/ui";
import { clockLabel } from "@hudson/ui-logic/inbox";
import { type Emit, iconButton } from "../inbox/rows.ts";
import { glyph } from "../review/glyphs.ts";
import { instructionsView } from "./instructions.ts";
import {
	canBuildWorkingDocument,
	deriveMilestonesFromDocument,
	deriveWorkingDocumentStage,
	MilestoneEditor,
	WorkingDocumentStageBadge,
} from "./milestones.ts";
import { type DocumentView, trialAddress } from "./model.ts";

type Act<Msg> = (id: string, value?: string) => Msg;
interface Look<Msg> {
	readonly view: DocumentView;
	readonly theme: ThemeMode;
	readonly nowMs: number;
	readonly act: Act<Msg>;
	readonly emit: Emit<Msg>;
}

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
const quiet = { "data-quiet": "true" };
const nameOf = (text: string) => {
	const plain = text.replace(/^[#>*\-\s]+/u, "").replace(/\s+/gu, " ");
	return plain.length > 48 ? `${plain.slice(0, 47).trimEnd()}…` : plain;
};

const words = <Msg>(h: Html.H<Msg>, text: string, theme: ThemeMode) =>
	MarkdownView(h, {
		snapshot: resolveCachedMarkdownSnapshot(`plan:${text}`, text, false),
		theme,
		streaming: false,
	});

function editor<Msg>(h: Html.H<Msg>, { act, view }: Look<Msg>) {
	const { editing, other } = view;
	return h.form
		.key("editor")
		.attrs({ "data-slot": "document-editor", "aria-label": "Write" })
		.on("submit", () => act("done"), { preventDefault: true })
		.children(
			h.textarea
				.attrs({ rows: "2", "aria-label": "Your words", "data-document-focus": "editor" })
				.value(editing?.text ?? "")
				.on("input", ({ value }) => act("text", value)),
			other === null
				? h.div.children(
						button(h, "Cancel", act("stop"), quiet),
						h.button.attrs({ type: "submit", "data-slot": "inbox-send" }).children("Done"),
					)
				: h.div
						.attrs({ role: "alert", "data-slot": "document-other" })
						.children(
							h.p.children(h.strong.children("In your other window: "), other),
							button(h, "Keep the other", act("keep-other")),
							button(h, "Keep mine", act("keep-mine")),
						),
		);
}

function askForm<Msg>(h: Html.H<Msg>, { act, view }: Look<Msg>) {
	return h.form
		.key("asking")
		.attrs({ "data-slot": "document-editor", "aria-label": "Ask your product manager" })
		.on("submit", () => act("send", "ask"), { preventDefault: true })
		.children(
			h.textarea
				.attrs({ rows: "1", "aria-label": "The part you’re sending", "data-quote": "" })
				.value(view.asking?.text ?? "")
				.on("input", ({ value }) => act("passage", value)),
			h.textarea
				.attrs({
					rows: "2",
					"aria-label": "Your question or idea",
					placeholder: "Ask, or say what you’d rather have",
					"data-document-focus": "asking",
				})
				.value(view.asking?.asked ?? "")
				.on("input", ({ value }) => act("asked", value)),
			h.div.children(
				button(h, "Cancel", act("unask"), quiet),
				button(h, "Make one to try", act("send", "try")),
				h.button.attrs({ type: "submit", "data-slot": "inbox-send" }).children("Ask"),
			),
		);
}

function editView<Msg>(h: Html.H<Msg>, edit: DocumentEdit, { act }: Look<Msg>) {
	return h.li
		.key(edit.editId)
		.attr("data-slot", "document-edit")
		.children(
			h.p.children(h.del.children(edit.find), " ", h.ins.children(edit.replace || "nothing")),
			edit.why ? h.p.children(edit.why) : null,
			h.div.children(
				button(h, "Use this", act("take", edit.editId), {
					"aria-label": `Use “${nameOf(edit.replace || "nothing")}”`,
				}),
				button(h, "Leave it", act("leave", edit.editId), {
					...quiet,
					"aria-label": `Leave “${nameOf(edit.replace || "nothing")}”`,
				}),
			),
		);
}

function trialView<Msg>(
	h: Html.H<Msg>,
	trial: DocumentTrial,
	several: boolean,
	{ act, emit, view }: Look<Msg>,
) {
	const { comparing } = view;
	const address = trialAddress(trial);
	if (address === null)
		return h.li.key(trial.digest).children(`${trial.label} is no longer available.`);
	return h.li
		.key(trial.digest)
		.attr("data-slot", "document-trial")
		.children(
			h.button
				.attrs({ type: "button", "data-slot": "brief-link", "aria-label": `Try ${trial.label}` })
				.on("click", () => emit({ kind: "review", id: "open", value: address }))
				.children(glyph(h, "window", 15), h.span.children(trial.label)),
			several
				? button(
						h,
						comparing === null
							? "Compare"
							: comparing === trial.digest
								? "Choose another"
								: "With this one",
						act("compare", trial.digest),
						{
							...quiet,
							"aria-label": `Compare ${trial.label}`,
							"aria-expanded": comparing === trial.digest ? "true" : "false",
						},
					)
				: null,
			trial.current ? null : h.small.children("Made before you changed this"),
		);
}

const openEdits = ({ edits }: DocumentPassage) => edits.filter(({ state }) => state === "open");

function answers<Msg>(
	h: Html.H<Msg>,
	passages: readonly DocumentPassage[],
	several: boolean,
	look: Look<Msg>,
) {
	const edits = passages.flatMap(openEdits);
	const trials = passages.flatMap((passage) => passage.trials);
	return [
		edits.length > 0
			? h.ul
					.key("edits")
					.attr("aria-label", "Suggested changes")
					.children(edits.map((edit) => editView(h, edit, look)))
			: null,
		trials.length > 0
			? h.ul
					.key("trials")
					.attr("aria-label", "Versions to try")
					.children(trials.map((trial) => trialView(h, trial, several, look)))
			: null,
	];
}

function blockView<Msg>(
	h: Html.H<Msg>,
	block: DocumentBlock,
	passages: readonly DocumentPassage[],
	several: boolean,
	look: Look<Msg>,
) {
	const { act, theme, view } = look;
	const { blockId, saved, text, theirs } = block;
	const changed = saved !== text;
	const editing = view.editing?.blockId === blockId;
	const old = view.before.includes(blockId);
	const name = nameOf(text);
	return h.li
		.key(blockId)
		.attrs({ "data-slot": "document-block", "data-changed": changed ? "true" : "false" })
		.children(
			editing
				? editor(h, look)
				: [
						h.div
							.key("text")
							.attrs({ "data-slot": "document-text", "data-block-text": blockId })
							.children(words(h, text, theme)),
						h.div
							.key("tools")
							.attrs({ "data-slot": "document-tools", role: "group", "aria-label": name })
							.children(
								iconButton(h, {
									icon: "compose",
									label: `Edit “${name}”`,
									onPress: act("edit", blockId),
									focus: `edit-${blockId}`,
								}),
								iconButton(h, {
									icon: "thread",
									label: `Ask about “${name}”`,
									onPress: act("ask", blockId),
									focus: `ask-${blockId}`,
								}),
								iconButton(h, {
									icon: "plus",
									label: `Write below “${name}”`,
									onPress: act("write", blockId),
								}),
								changed && saved !== null
									? iconButton(h, {
											icon: "clock",
											label: "What it said before",
											onPress: act("before", blockId),
											expanded: old,
										})
									: null,
							),
					],
			old && saved !== null && changed
				? h.p.key("old").attr("data-slot", "document-old").children(h.del.children(saved))
				: null,
			theirs === null
				? null
				: h.div
						.key("theirs")
						.attrs({ role: "alert", "data-slot": "document-other" })
						.children(
							h.p.children(
								h.strong.children("The plan now says: "),
								theirs || "nothing. This part was taken out.",
							),
							button(h, "Use this", act("theirs", blockId)),
							button(h, "Keep mine", act("mine", blockId)),
						),
			view.asking?.blockId === blockId ? askForm(h, look) : null,
			...answers(h, passages, several, look),
			view.editing?.blockId === null && view.editing.after === blockId ? editor(h, look) : null,
		);
}

function saveBar<Msg>(h: Html.H<Msg>, { act, view }: Look<Msg>) {
	return h.form
		.key("save")
		.attrs({ "data-slot": "document-save", "aria-label": "Save to the plan" })
		.on("submit", () => act("save"), { preventDefault: true })
		.children(
			h.input
				.attrs({
					type: "text",
					maxlength: "300",
					"aria-label": "Why",
					placeholder: "Why? (optional)",
				})
				.value(view.why)
				.on("input", ({ value }) => act("why", value)),
			button(h, "Undo everything", act("discard"), quiet),
			h.button.attrs({ type: "submit", "data-slot": "inbox-send" }).children("Save to the plan"),
		);
}

function history<Msg>(h: Html.H<Msg>, document: WorkingDocument, { act, nowMs }: Look<Msg>) {
	const earlier = document.versions.filter(({ version }) => version !== document.version);
	return earlier.length === 0
		? null
		: h.details
				.key("history")
				.attr("data-slot", "document-history")
				.children(
					h.summary.children("Earlier versions"),
					h.ul.children(
						earlier.map(({ at, by, version, why }) =>
							h.li
								.key(String(version))
								.children(
									h.span.children(
										`${clockLabel(at, nowMs)}, ${by === "you" ? "you" : "your product manager"}`,
									),
									why ? h.p.children(why) : null,
									button(h, "Use this again", act("restore", String(version)), quiet),
								),
						),
					),
				);
}

export function documentView<Msg>(
	h: Html.H<Msg>,
	view: DocumentView,
	{ emit, nowMs, theme }: Pick<Look<Msg>, "emit" | "nowMs" | "theme">,
) {
	const act: Act<Msg> = (id, value) =>
		emit({ kind: "document", id, ...(value === undefined ? {} : { value }) });
	const look: Look<Msg> = { view, act, emit, nowMs, theme };
	const { document, editing, message, status } = view;
	const passages = document?.passages ?? [];
	const several = passages.flatMap(({ trials }) => trials).length > 1;
	const lost = passages.filter(
		(passage) =>
			passage.blockId === null && (openEdits(passage).length > 0 || passage.trials.length > 0),
	);
	const milestones = document ? deriveMilestonesFromDocument(document) : [];
	const stage = document ? deriveWorkingDocumentStage(document, milestones) : null;
	const buildAllowed = document && stage ? canBuildWorkingDocument(stage, document) : false;
	const buildBtn =
		document && stage
			? h.button
					.attrs({
						type: "button",
						"data-slot": "working-document-build",
						...(buildAllowed ? {} : { disabled: "" }),
					})
					.children("Build")
			: null;
	return h.aside.attrs({ "data-slot": "document-panel", "aria-label": "Plan" }).children(
		h.header.children(
			h.h2.attrs({ tabindex: "-1", "data-document-focus": "title" }).children("Plan"),
			stage ? WorkingDocumentStageBadge(h, stage) : null,
			buildBtn && buildAllowed && stage
				? buildBtn.on("click", () => act("build", stage))
				: buildBtn,
			document?.canUndo
				? iconButton(h, { icon: "rotate-ccw", label: "Undo", onPress: act("undo") })
				: null,
			document?.canRedo
				? iconButton(h, { icon: "refresh", label: "Redo", onPress: act("redo") })
				: null,
			iconButton(h, { icon: "close", label: "Close the plan", onPress: act("show") }),
		),
		message ? h.p.attrs({ role: "status", "data-slot": "board-quiet" }).children(message) : null,
		status === "ready" && document
			? [
					document.blocks.length > 0
						? h.ol
								.key("blocks")
								.attr("data-slot", "document-blocks")
								.children(
									document.blocks.map((block) =>
										blockView(
											h,
											block,
											passages.filter(({ blockId }) => blockId === block.blockId),
											several,
											look,
										),
									),
								)
						: null,
					editing?.blockId === null && editing.after === null
						? editor(h, look)
						: h.button
								.key("write")
								.attrs({
									type: "button",
									"data-slot": "document-write",
									"data-document-focus": "write",
								})
								.on("click", () => act("write", document.blocks.at(-1)?.blockId ?? ""))
								.children(document.blocks.length > 0 ? "Keep writing…" : "Start writing…"),
					...lost.flatMap((passage) => answers(h, [passage], several, look)),
					MilestoneEditor(h, { milestones, emit }),
					document.changed ? saveBar(h, look) : null,
					history(h, document, look),
					view.known
						? instructionsView(h, {
								scope: view.scope,
								known: view.known,
								form: view.settling,
								emit,
							})
						: null,
				]
			: h.p
					.attrs({ role: "status", "data-slot": "board-quiet" })
					.children(
						status === "failed" ? "The plan couldn’t be loaded. " : "Looking…",
						status === "failed" ? button(h, "Try again", act("retry")) : null,
					),
	);
}
