import type * as Html from "@effect/ui/html/Html";
import type { BoardFigure } from "@hudson/platform/whiteboard";
import { type IconName, renderIcon } from "@hudson/ui";
import { creativeCanvasBar } from "../studio/creative-canvas.ts";
import {
	type BoardModel,
	connector,
	describe,
	lines,
	type Note,
	path,
	rect,
	selected,
	type Tool,
	tools,
} from "./scene.ts";

const marks = {
	screen: "M3 4h18v14H3z M8 21h8 M12 8v7 M9 11l3-3 3 3",
	point: "M4 3l5 17 3.3-7.3L20 9z M13 13l6 6",
	note: "M4 4h16v11l-5 5H4z M15 20v-5h5 M8 9h8m-8 4h4",
	arrow: "M4 19L19 4m-10 0h10v10",
	pen: "M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1z M14 6l4 4 M4 16l4 4",
	erase:
		"m3 13 10-10a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3L11 21H9l-6-5a2 2 0 0 1 0-3z M8 8l8 8 M11 21h10",
	pan: "M7 12V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-12 5L3 13a1.7 1.7 0 0 1 2.8-2Z",
	undo: "M9 5 3 11l6 6M4 11h10a6 6 0 0 1 6 6v2",
	redo: "m15 5 6 6-6 6m5-6H10a6 6 0 0 0-6 6v2",
	muted:
		"M4 4l16 16M9 5a3 3 0 0 1 6 0v5m-6 0v1a3 3 0 0 0 4 3m-8-3a7 7 0 0 0 11 6m3-6a7 7 0 0 1-1 3m-6 4v3m-3 0h6",
};
const names: Record<Tool, string> = {
	point: "Select",
	note: "Add note",
	arrow: "Connect notes",
	pen: "Draw",
	erase: "Erase",
	pan: "Pan",
};
type SymbolName = IconName | keyof typeof marks;
function symbol<Msg>(h: Html.H<Msg>, name: SymbolName) {
	if (!Object.hasOwn(marks, name)) return renderIcon(h, name as IconName, { size: 17 });
	return h.svg
		.attrs({
			viewBox: "0 0 24 24",
			width: "18",
			height: "18",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.75",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"aria-hidden": "true",
		})
		.children(h.path.attr("d", marks[name as keyof typeof marks]));
}
function button<Msg>(
	h: Html.H<Msg>,
	action: string,
	label: string,
	icon?: SymbolName,
	opts: { text?: boolean; pressed?: boolean; disabled?: boolean } = {},
) {
	return h.button
		.attrs({
			type: "button",
			title: label,
			"aria-label": label,
			"data-wb": action,
			...(opts.disabled ? { disabled: "" } : {}),
			...(opts.pressed === undefined
				? {}
				: { "aria-pressed": opts.pressed ? ("true" as const) : ("false" as const) }),
		})
		.children(icon ? symbol(h, icon) : null, opts.text || !icon ? h.span.children(label) : null);
}
function drawing<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const { camera, ghost } = m;
	const list = m.board.document.figures;
	const all = ghost ? [...list.filter((f) => f.id !== ghost.id), ghost] : list;
	const notes = new Map<string, Note>();
	for (const f of all) if (f.kind === "note") notes.set(f.id, f);
	const attrs = (f: BoardFigure) => ({
		"data-object": f.id,
		"data-color": f.color,
		"data-selected": String(f.id === m.board.selection || m.from === f.id),
		"aria-label": describe(f),
	});
	const edges = all.flatMap((f) => {
		if (f.kind === "arrow") {
			const arrow = connector(f, notes);
			return arrow ? [{ item: f, ...arrow }] : [];
		}
		return [];
	});
	const grid = 24 * camera.zoom;
	return h.div
		.class("wb-stage")
		.attrs({
			"data-wb-stage": "",
			"data-tool": m.tool,
			tabindex: "0",
			role: "group",
			"aria-label": "Whiteboard canvas",
		})
		.style({
			backgroundPosition: `${camera.x}px ${camera.y}px`,
			backgroundSize: `${Math.max(12, grid)}px ${Math.max(12, grid)}px`,
		})
		.children(
			h.div
				.class("wb-world")
				.style({
					transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.zoom})`,
				})
				.children(
					h.svg
						.class("wb-wires")
						.attrs({
							width: "1",
							height: "1",
							overflow: "visible",
							fill: "none",
							"stroke-linecap": "round",
							"stroke-linejoin": "round",
						})
						.children(
							edges.map(({ item, d }) =>
								h.path
									.key(`arrow-${item.id}`)
									.attrs({ ...attrs(item), tabindex: "0", role: "button", d }),
							),
							all.map((f) =>
								f.kind === "line"
									? h.path
											.key(`ink-${f.id}`)
											.attrs({ ...attrs(f), tabindex: "0", role: "button", d: path(f.points) })
									: null,
							),
						),
					[...notes.values()].map((item) =>
						h.button
							.key(item.id)
							.class("wb-note")
							.attrs({ type: "button", ...attrs(item) })
							.style({ left: `${item.x}px`, top: `${item.y}px`, height: `${rect(item).height}px` })
							.children(lines(item.text).join("\n")),
					),
					edges.map(({ item, x, y }) =>
						h.button
							.key(`tag-${item.id}`)
							.class("wb-label")
							.attrs({ type: "button", ...attrs(item), "data-empty": String(!item.text) })
							.style({ left: `${x}px`, top: `${y}px` })
							.children(item.text),
					),
				),
			m.loaded && list.length === 0 && !ghost && !m.edit && m.tool === "point"
				? h.div.class("wb-empty").children(
						h.svg
							.attrs({
								viewBox: "0 0 142 62",
								width: "142",
								height: "62",
								fill: "none",
								stroke: "currentColor",
								"stroke-width": "1.75",
								"stroke-linecap": "round",
								"stroke-linejoin": "round",
								"aria-hidden": "true",
							})
							.children(
								h.path.attr(
									"d",
									"M9 13Q20 9 46 12L45 43Q19 46 7 42ZM97 23Q111 20 134 24L133 54Q117 53 96 55Z",
								),
								h.path.attrs({ d: "M54 29Q75 10 90 33M79 30l11 3-1-11", class: "wb-ink" }),
								h.path.attrs({ d: "M16 22h20m-20 7h12m77 4h20m-20 7h12", opacity: "0.45" }),
							),
						h.strong.children(
							m.voice === "off"
								? "What shall we work through?"
								: "Ask Hudson to draw the first step.",
						),
						h.span.children(
							m.voice === "off"
								? "Start voice and ask for a diagram, or double-click to add a note."
								: "You can interrupt, point to an arrow or add your own notes.",
						),
					)
				: null,
		);
}

function toolsView<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const item = selected(m);
	return h.div
		.class("wb-toolbar")
		.attrs({ role: "group", "aria-label": "Drawing tools" })
		.children(
			h.div
				.class("wb-group")
				.children(
					tools.map((tool) =>
						button(h, tool, names[tool], tool, { pressed: m.tool === tool, disabled: !m.loaded }),
					),
				),
			h.div.class("wb-group wb-colors").children(
				["blue", "green", "amber", "plum", "slate"].map((color) =>
					h.button
						.attrs({
							type: "button",
							"data-wb": "color",
							"data-color": color,
							"aria-pressed": m.color === color ? "true" : "false",
							"aria-label": `Use ${color}`,
							title: `Use ${color}`,
						})
						.children(h.span),
				),
			),
			h.div
				.class("wb-group")
				.children(
					button(h, "undo", "Undo", "undo", { disabled: !m.board.undo || m.pending }),
					button(h, "redo", "Redo", "redo", { disabled: !m.board.redo || m.pending }),
				),
			item
				? h.div
						.class("wb-group")
						.children(
							item.kind !== "line"
								? button(h, "edit", item.kind === "note" ? "Edit note" : "Label arrow", "compose")
								: null,
							button(h, "delete", "Delete selection", "trash", { disabled: m.pending }),
						)
				: null,
		);
}

function editor<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const edit = m.edit;
	if (!edit) return null;
	const note = edit.figure.kind === "note";
	const label = note ? "Note text" : "Arrow label";
	return h.form
		.key(edit.figure.id)
		.class("wb-editor")
		.attrs({ "data-wb-form": "edit", "aria-label": label })
		.children(
			h.label.children(
				h.span.children(label),
				h.textarea.attrs({
					"data-wb-text": "",
					rows: note ? "3" : "2",
					maxlength: note ? "180" : "60",
					"aria-label": label,
				}),
			),
			h.div.children(
				button(h, "cancel-edit", "Cancel"),
				h.button
					.attrs({ type: "submit", "data-wb-save": "", ...(m.pending ? { disabled: "" } : {}) })
					.children("Save"),
			),
		);
}

function projectAccess<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const disabled = m.voice !== "off" || m.picking;
	return h.div.class("wb-project-access").children(
		h.strong.children("Investigate a project"),
		h.p.children(
			"Hudson’s orchestrator can ask read-only workers to find evidence. They use your Codex plan and share source names and excerpts with OpenAI.",
		),
		m.project
			? button(
					h,
					"project",
					m.shareProject ? "Project access on" : "Allow project access",
					m.shareProject ? "check" : "plus",
					{ text: true, pressed: m.shareProject, disabled },
				)
			: null,
		m.project
			? h.p.children(
					`${m.project.name} · Goals, decisions, assignments and reports from this project.`,
				)
			: null,
		m.folder
			? h.div
					.class("wb-file")
					.children(
						h.span.children(m.folder.name),
						button(h, "forget-folder", "Remove project folder", "close", { disabled }),
					)
			: button(h, "folder", m.picking ? "Choosing…" : "Choose project folder", "file", {
					text: true,
					disabled,
				}),
		h.p.children(
			"Only choose a folder you trust. Workers can search its code and documents until this call ends.",
		),
	);
}

function evidencePanel<Msg>(h: Html.H<Msg>, m: BoardModel) {
	return h.aside
		.class("wb-panel wb-evidence")
		.attr("aria-label", "Investigation findings")
		.children(
			h.div
				.class("wb-panel-head")
				.children(h.strong.children("Findings"), button(h, "dismiss", "Close panel", "close")),
			h.div.class("wb-findings").children(
				m.inquiries.map((entry) =>
					h.section.children(
						h.span
							.class("wb-outcome")
							.attr("data-status", entry.status)
							.children(
								entry.status === "succeeded"
									? "Sources found"
									: entry.status === "partial"
										? "Partial answer"
										: entry.status === "working"
											? "Investigating"
											: entry.status === "stopped"
												? "Stopped"
												: "Unverified",
							),
						h.strong.children(entry.question),
						h.p.children(entry.message),
						(entry.reports ?? []).map((report, i) =>
							h.div.class("wb-finding").children(
								h.strong
									.attr("title", report.task)
									.children(
										`Worker ${i + 1} · ${report.source === "folder" ? "Project folder" : "Hudson records"}`,
									),
								h.p.children(report.summary),
								report.citations.map(({ location, excerpt }) =>
									h.details.children(h.summary.children(location), h.pre.children(excerpt)),
								),
							),
						),
					),
				),
				h.p
					.class("wb-retention")
					.children("The last eight investigations stay here until you close this board."),
			),
		);
}

function status<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const current = m.inquiries[0];
	if (!current) return null;
	const pending = current.status === "working";
	const count = current.reports?.reduce((sum, report) => sum + report.citations.length, 0) ?? 0;
	const findings = count === 1 ? "1 excerpt" : `${count} excerpts`;
	return h.div.class("wb-investigation").children(
		h.span
			.attr("role", "status")
			.children(
				current.status === "partial" ? `Partial answer · ${current.message}` : current.message,
			),
		pending
			? button(h, "stop-inquiry", "Stop investigation", "stop", { text: true })
			: button(h, "evidence", count ? `Findings · ${findings}` : "Findings", "file", {
					text: true,
					pressed: m.panel === "evidence",
				}),
	);
}

function voicePanel<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const settings = m.panel === "voice";
	const title = settings ? "Voice settings" : "Live sharing";
	return h.aside
		.class("wb-panel")
		.attr("aria-label", title)
		.children(
			h.div
				.class("wb-panel-head")
				.children(h.strong.children(title), button(h, "dismiss", "Close panel", "close")),
			settings
				? h.div.class("wb-access wb-options").children(
						h.strong.children("Reply pace"),
						h.div
							.class("wb-paces")
							.children(
								(["patient", "natural", "quick"] as const).map((p) =>
									button(
										h,
										p,
										p === "patient" ? "Patient" : p === "quick" ? "Quick" : "Natural",
										undefined,
										{ pressed: m.pace === p },
									),
								),
							),
						h.p.children(
							m.pace === "patient"
								? "Give me time to think between phrases."
								: m.pace === "quick"
									? "Keep answers short and respond promptly."
									: "Follow the rhythm of the conversation.",
						),
						button(h, "allow-visuals", "Allow live sharing", m.visuals ? "check" : "screen", {
							text: true,
							pressed: m.visuals,
						}),
						h.p.children("Nothing is shown until you choose Share during a call."),
						h.strong.children("ChatGPT account voice"),
						m.loadingVoices
							? h.p.attr("role", "status").children("Checking account voices…")
							: m.voices
								? h.div.class("wb-voice-choice").children(
										h.select.attrs({ "aria-label": "Account voice", "data-wb-voice": "" }).children(
											m.voices.voices.map((v) =>
												h.option
													.key(v.voice)
													.attrs({
														value: v.voice,
														...(m.choice === v.voice ? { selected: "" } : {}),
													})
													.children(v.name + (v.accent ? ` · ${v.accent}` : "")),
											),
										),
										button(h, "save-voice", "Change account voice", undefined, {
											disabled: m.choice === m.voices.selected,
										}),
									)
								: button(h, "reload-voices", "Reload voices"),
						h.p.children(
							"Changing this voice affects future calls across your account. Pace and sharing apply here only.",
						),
					)
				: h.div.class("wb-access wb-options").children(
						m.live === "ready" || m.live === "starting"
							? [
									h.p.children("Choose what to show OpenAI. Your microphone stays independent."),
									button(h, "share-board", "Share board", "pen", {
										text: true,
										disabled: m.live !== "ready",
									}),
									h.p.children(
										"Only the drawing in view and your pointer. Drafts and side panels stay private.",
									),
									button(h, "share-screen", "Share window or screen", "screen", {
										text: true,
										disabled: m.live !== "ready",
									}),
									h.p.children(
										"Everything visible in your choice can be sent, including notifications. Hide sensitive information first.",
									),
									h.p.children(
										"Stopping prevents new frames. Earlier images can remain in this conversation.",
									),
								]
							: h.p.children(
									m.live === "off"
										? "Waiting for Codex to confirm live sharing…"
										: "Live sharing is unavailable for this call. You can still talk and use the drawing tools.",
								),
					),
		);
}

function panel<Msg>(h: Html.H<Msg>, m: BoardModel) {
	if (m.panel === "voice" || m.panel === "visuals") return voicePanel(h, m);
	if (m.panel === "evidence") return evidencePanel(h, m);
	const text = m.panel === "conversation";
	const title = text ? "Conversation" : "What Hudson can read";
	return h.aside
		.class("wb-panel")
		.attr("aria-label", title)
		.children(
			h.div
				.class("wb-panel-head")
				.children(h.strong.children(title), button(h, "dismiss", "Close panel", "close")),
			text
				? h.div.class("wb-history").children(
						m.captions.length === 0
							? h.p.children(
									"Your conversation will appear here during the call. Closing the board clears this transcript.",
								)
							: null,
						m.captions.map((c) =>
							h.div.children(
								h.strong.children(c.role === "user" ? "You" : "Hudson"),
								h.p.children(c.text),
							),
						),
						m.captions.length ? button(h, "copy", "Copy transcript", "copy", { text: true }) : null,
					)
				: h.div.class("wb-access").children(
						h.p.children(
							"Voice shares your audio and whiteboard with OpenAI. Choose what else to include.",
						),
						projectAccess(h, m),
						h.strong.class("wb-share-heading").children("Share for this discussion"),
						m.canShareRoom
							? button(
									h,
									"share",
									m.shareRoom ? "Recent messages included" : "Include recent messages",
									m.shareRoom ? "check" : "plus",
									{ text: true, pressed: m.shareRoom, disabled: m.voice !== "off" },
								)
							: null,
						m.canShareRoom
							? h.p.children(
									"Up to 12 recent messages when you start voice. Drafts, attachments and tool output stay out.",
								)
							: null,
						m.brief
							? button(
									h,
									"brief",
									m.shareBrief ? "Project brief included" : "Include project brief",
									m.shareBrief ? "check" : "plus",
									{ text: true, pressed: m.shareBrief, disabled: m.voice !== "off" },
								)
							: null,
						m.brief
							? h.details.children(
									h.summary.children("Preview project brief"),
									h.p.children(m.brief),
								)
							: null,
						button(h, "files", "Choose text or code files", "file", {
							text: true,
							disabled: m.voice !== "off",
						}),
						h.input.attrs({ type: "file", "data-wb-files": "", hidden: "", multiple: "" }),
						m.sharedFiles.map((file, i) =>
							h.div.class("wb-file").children(
								h.span.children(file.name),
								button(h, `remove-${i}`, `Remove ${file.name}`, "close", {
									disabled: m.voice !== "off",
								}),
							),
						),
						h.p.children(
							"Only choose files you’re comfortable sharing. Files leave the board when you close it.",
						),
						m.voice !== "off" ? h.p.children("End the call to change shared material.") : null,
					),
		);
}

const states = {
	connecting: "Connecting…",
	listening: "Listening",
	hearing: "Hearing you",
	speaking: "Speaking",
	off: "",
};
function conversation<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const busy = m.voice !== "off";
	const joined = busy && m.voice !== "connecting";
	const caption = m.partial.user || m.partial.assistant || m.captions.at(-1)?.text;
	const user = m.partial.user || (!m.partial.assistant && m.captions.at(-1)?.role === "user");
	const sharedCount =
		m.sharedFiles.length +
		Number(m.shareRoom) +
		Number(m.shareBrief) +
		Number(m.shareProject) +
		Number(Boolean(m.folder));
	const footer = h.footer.key("conversation");
	const controls = h.div.key("controls");
	return footer.class("wb-footer").children(
		status(h, m),
		m.live === "board" || m.live === "screen"
			? h.div
					.key("sharing")
					.class("wb-sharing")
					.children(
						h.strong
							.attr("role", "status")
							.children(
								m.live === "board" ? "Sharing board with OpenAI" : "Sharing screen with OpenAI",
							),
						button(h, "stop-sharing", "Stop sharing", "stop", { text: true }),
					)
			: null,
		caption && busy
			? h.div
					.class("wb-caption")
					.children(
						h.strong.children(user ? "You" : "Hudson"),
						h.span.children(caption.length > 185 ? `…${caption.slice(-182)}` : caption),
					)
			: null,
		controls.class("wb-call").children(
			!busy
				? button(h, "voice", "Voice settings", "settings", {
						pressed: m.panel === "voice",
						disabled: !m.loaded,
					})
				: joined && m.live !== "board" && m.live !== "screen"
					? button(h, "visuals", "Share", "screen", { text: true, pressed: m.panel === "visuals" })
					: null,
			button(h, "sources", sharedCount ? `Context (${sharedCount})` : "Context", "file", {
				text: true,
				pressed: m.panel === "sources",
			}),
			busy
				? h.span
						.class("wb-state")
						.attr("role", "status")
						.children(
							m.muted
								? "Muted"
								: m.thinking && m.voice === "listening"
									? "Thinking…"
									: states[m.voice],
						)
				: null,
			joined
				? h.form
						.key("question")
						.attrs({ "data-wb-form": "ask", "aria-label": "Type a question" })
						.children(
							h.input.attrs({
								type: "text",
								"aria-label": "Question for Hudson",
								placeholder: m.board.selection ? "Ask about the selection…" : "Ask Hudson…",
								maxlength: "2000",
								autocomplete: "off",
							}),
							h.button
								.attrs({ type: "submit", "aria-label": "Ask Hudson", title: "Ask Hudson" })
								.children(renderIcon(h, "send")),
						)
				: null,
			!busy
				? h.span
						.class("wb-policy")
						.children("Voice uses your Codex plan. Audio and board content go to OpenAI.")
				: null,
			joined
				? button(h, "mute", m.muted ? "Unmute" : "Mute", m.muted ? "muted" : "mic", {
						pressed: m.muted,
					})
				: null,
			button(
				h,
				busy ? "end" : "call",
				busy ? (joined ? "End call" : "Cancel") : "Start voice",
				busy ? "stop" : "mic",
				{ text: true, disabled: !busy && (!m.loaded || m.picking || m.loadingVoices) },
			),
		),
	);
}

export function whiteboardView<Msg>(h: Html.H<Msg>, m: BoardModel) {
	const hint =
		m.tool === "arrow"
			? m.from
				? "Choose a second note."
				: "Choose the first note."
			: m.tool === "note"
				? "Click to place a note."
				: m.tool === "pen"
					? "Drag to draw."
					: m.tool === "erase"
						? "Choose an object to erase."
						: m.tool === "pan"
							? "Drag to move the board."
							: "";
	return h.section
		.class("wb-room")
		.attr("aria-label", "Interactive whiteboard")
		.children(
			h.header.class("wb-top").children(
				h.div.class("wb-title").children(h.strong.children("Whiteboard"), h.span.children(m.title)),
				h.div.class("wb-actions").children(
					h.span
						.class("wb-save")
						.attr("aria-live", "polite")
						.children(!m.loaded ? "" : m.pending ? "Saving…" : "Saved on this device"),
					button(h, "history", "Conversation", "thread", { pressed: m.panel === "conversation" }),
					button(h, "clear", "Clear board", "trash", {
						disabled: m.board.document.figures.length === 0 || m.pending,
					}),
					button(h, "close", "Close whiteboard", "close"),
				),
			),
			creativeCanvasBar(h, {
				mode: "whiteboard",
				itemCount: m.board.document.figures.length,
				zoomPct: Math.round(m.camera.zoom * 100),
				statusLabel: !m.loaded ? "Loading…" : m.pending ? "Saving…" : "Saved",
			}),
			h.div
				.class("wb-body")
				.children(
					h.div
						.class("wb-desk")
						.children(
							drawing(h, m),
							toolsView(h, m),
							h.div
								.class("wb-zoom")
								.children(
									button(h, "out", "Zoom out", "minus"),
									button(h, "reset", `${Math.round(m.camera.zoom * 100)}%`),
									button(h, "in", "Zoom in", "plus"),
									button(h, "fit", "Fit drawing", "maximize"),
								),
							hint && !m.edit ? h.div.class("wb-hint").attr("role", "status").children(hint) : null,
							m.confirming
								? h.div
										.class("wb-confirm")
										.children(
											h.strong.children("Clear this board?"),
											button(h, "cancel-clear", "Cancel"),
											button(h, "confirm-clear", "Clear board"),
										)
								: null,
							editor(h, m),
						),
					m.panel ? panel(h, m) : null,
				),
			m.error
				? h.div
						.class("wb-error")
						.attr("role", "alert")
						.children(
							h.span.children(m.error),
							button(h, "dismiss-error", "Dismiss message", "close"),
						)
				: null,
			conversation(h, m),
		);
}
