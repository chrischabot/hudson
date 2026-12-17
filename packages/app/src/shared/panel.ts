import type * as Html from "@effect/ui/html/Html";
import type { SharedComment, SharedPosition, SharedView } from "@hudson/protocol/shared-ops";
import type { LiveDraft } from "@hudson/protocol/ssp/shared";
import { renderIcon } from "@hudson/ui";
import { glyph } from "../review/glyphs.ts";
import type { ReviewViewData } from "../review/model.ts";
import type { ReviewEmit } from "../review/panel-view.ts";
import { face } from "./face.ts";
import { audience, beingWritten, pickedIn, type SharedRoom } from "./model.ts";
import { named, openComments, sameSpot } from "./words.ts";

const time = (at: number) =>
	new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

const mini = <Msg>(
	h: Html.H<Msg>,
	icon: "check" | "refresh" | "reply" | "trash",
	label: string,
	onPress: Msg,
	pressed?: boolean,
) =>
	h.button
		.attrs({
			type: "button",
			"data-slot": "review-mini",
			"aria-label": label,
			title: label,
			...(pressed === undefined ? {} : { "aria-pressed": pressed ? "true" : "false" }),
		})
		.on("click", () => onPress)
		.children(icon === "reply" ? glyph(h, icon, 14) : renderIcon(h, icon, { size: 14 }));

const TOLD: Readonly<Partial<Record<SharedComment["state"], string>>> = {
	applied: "Sent to the agents",
	withdrawn: "Taken back",
};

function comment<Msg>(
	h: Html.H<Msg>,
	data: ReviewViewData,
	{ room, view }: { readonly room: SharedRoom; readonly view: SharedView },
	entry: SharedComment,
	emit: ReviewEmit<Msg>,
) {
	const { anchor, author, body, digest, id, name, settledBy, state } = entry;
	const mine = author === room.me;
	const allowed = view.open && !mine && room.role === "owner";
	const old = digest !== view.digest && !view.options.some((option) => option.digest === digest);
	const pickable = room.role === "owner" && openComments(view).includes(entry) && !old;
	const picked = pickable && pickedIn(room).includes(entry);
	const replies = view.comments.filter(
		(other) => other.answers === id && other.state !== "withdrawn",
	);
	const told = state === "resolved" ? `Settled by ${settledBy ?? name}` : TOLD[state];
	const lost = anchor !== null && data.found[id] === null && digest === data.place.digest;
	return h.li
		.key(id)
		.attrs({
			"data-slot": "review-note",
			"data-settled": state === "submitted" ? "false" : "true",
			"data-selected": data.selected === id ? "true" : "false",
		})
		.children(
			h.div.attr("data-slot", "review-note-head").children(
				face(h, { key: author, name }),
				h.strong.children(mine ? "You" : name),
				told
					? h.small.children(told)
					: h.time.attr("datetime", new Date(entry.at).toISOString()).children(time(entry.at)),
				view.open && !mine && state === "submitted"
					? mini(
							h,
							"reply",
							`Reply to ${name}`,
							emit({ name: "shared-reply", value: id }),
							room.answering === id,
						)
					: null,
				allowed && state === "submitted"
					? mini(h, "check", "Settle this", emit({ name: "shared-resolve", value: id }))
					: allowed && state === "resolved"
						? mini(h, "refresh", "Open this again", emit({ name: "shared-reopen", value: id }))
						: null,
				mine && view.open && state === "submitted"
					? mini(h, "trash", "Take this back", emit({ name: "shared-withdraw", value: id }))
					: null,
				pickable
					? h.button
							.attrs({
								type: "button",
								role: "checkbox",
								"data-slot": "shared-pick",
								"aria-checked": picked ? "true" : "false",
								"aria-label": `Include “${body}”`,
							})
							.on("click", () => emit({ name: "shared-pick", value: id }))
					: null,
			),
			state === "withdrawn"
				? null
				: h.button
						.attrs({
							type: "button",
							"data-slot": "review-note-text",
							"aria-label": `${body}${anchor ? `. On ${anchor.label}. Show it` : ""}`,
						})
						.on("click", () => emit({ name: "select", value: id }))
						.children(body),
			old
				? h.small.attr("data-slot", "review-on").children("About an earlier version")
				: lost
					? h.small.attr("data-slot", "review-on").children(`${anchor.label} · Location changed`)
					: null,
			replies.map((reply) =>
				h.div
					.key(reply.id)
					.attr("data-slot", "shared-answer")
					.children(
						face(h, { key: reply.author, name: reply.name }, 18),
						h.p.children(
							h.strong.children(reply.author === room.me ? "You" : reply.name),
							" ",
							reply.body,
						),
					),
			),
		);
}

function writing<Msg>(h: Html.H<Msg>, { author, caret, draft, name, state, text }: LiveDraft) {
	return h.li
		.key(`live-${draft}`)
		.attrs({ "data-slot": "review-note", "data-live": state })
		.children(
			h.div
				.attr("data-slot", "review-note-head")
				.children(
					face(h, { key: author, name }),
					h.strong.children(name),
					h.small.children(state === "writing" ? "Writing" : "Draft"),
				),
			h.p
				.attr("data-slot", "review-note-text")
				.children(
					state === "writing"
						? [
								text.slice(0, caret),
								h.span.attrs({ "data-slot": "shared-caret", "aria-hidden": "true" }),
								text.slice(caret),
							]
						: text,
				),
		);
}

function choices<Msg>(
	h: Html.H<Msg>,
	data: ReviewViewData,
	room: SharedRoom,
	view: SharedView,
	emit: ReviewEmit<Msg>,
) {
	const { me, role, vote } = room;
	const { choice, options, positions } = view;
	if (options.length === 0) return null;
	const own = positions.find(({ author, current }) => author === me && current);
	const chosen =
		vote === null
			? role === "owner"
				? choice?.current
					? choice.option
					: null
				: (own?.option ?? null)
			: vote.option;
	const said = ({ author, current, name, words }: SharedPosition) =>
		h.div
			.key(author)
			.attrs({ "data-slot": "shared-answer", "data-old": current ? "false" : "true" })
			.children(
				face(h, { key: author, name }, 18),
				h.p.children(
					h.strong.children(author === me ? "You" : name),
					` ${words}${current ? "" : " (before the last change)"}`,
				),
			);
	const abstained = positions.filter(({ option }) => option === null);
	return h.section.attrs({ "data-slot": "shared-choices" }).children(
		h.div.attrs({ role: "radiogroup", "aria-label": view.question }).children(
			options.map(({ digest, name }, index) =>
				h.div.key(String(index)).children(
					h.div.attr("data-slot", "shared-option-row").children(
						h.button
							.attrs({
								type: "button",
								role: "radio",
								"data-slot": "shared-option",
								"aria-checked": chosen === index ? "true" : "false",
								...(view.open ? {} : { disabled: "" }),
							})
							.on("click", () => emit({ name: "shared-vote", value: String(index) }))
							.children(h.span.attr("aria-hidden", "true"), name),
						digest !== null && digest !== data.place.digest
							? h.button
									.attrs({
										type: "button",
										"data-slot": "review-link",
										"aria-label": `See ${name}`,
									})
									.on("click", () => emit({ name: "shared-look", value: digest }))
									.children("See it")
							: null,
					),
					positions.filter(({ option }) => option === index).map(said),
				),
			),
		),
		abstained.map(said),
		vote === null
			? role === "guest" && !own && view.open
				? h.button
						.attrs({ type: "button", "data-slot": "review-link" })
						.on("click", () => emit({ name: "shared-vote", value: "" }))
						.children("I’d rather not choose")
				: null
			: h.div.attr("data-slot", "shared-why").children(
					h.textarea
						.attrs({ rows: "2", "aria-label": "Why?", placeholder: "Why?" })
						.value(vote.words)
						.on("input", ({ value }) => emit({ name: "shared-vote-words", value })),
					h.button
						.attrs({ type: "button", "data-slot": "review-accept" })
						.on("click", () => emit({ name: "shared-answer" }))
						.children(
							vote.option === null
								? "Send without choosing"
								: role === "owner"
									? `Choose “${options[vote.option]?.name}”`
									: `Send “${options[vote.option]?.name}”`,
						),
				),
		choice
			? h.p
					.attr("data-slot", "shared-chosen")
					.children(
						renderIcon(h, "check-circle", { size: 15 }),
						h.span.children(
							`${role === "owner" ? "You" : view.owner.name} chose “${options[choice.option]?.name}”${choice.current ? "." : " before the last change."}${choice.why ? ` ${choice.why}` : ""}`,
						),
					)
			: null,
	);
}

export function sharedBody<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const room = data.shared;
	const view = room?.view;
	if (!room || !view) return null;
	const top = view.comments.filter(
		({ answers, author, state }) =>
			answers === null && (state !== "withdrawn" || author === room.me),
	);
	const live = room.quiet ? [] : beingWritten(room);
	const spots = openComments(view).filter(({ id }) => sameSpot(openComments(view)).has(id));
	const label = spots[0]?.anchor?.label;
	return [
		h.div
			.key("question")
			.attr("data-slot", "shared-question")
			.children(
				face(h, view.owner),
				h.p.children(
					h.strong.children(room.role === "owner" ? "You" : view.owner.name),
					" ",
					view.question,
				),
			),
		choices(h, data, room, view, emit),
		room.role === "owner" && label
			? h.p
					.key("clash")
					.attr("data-slot", "review-audience")
					.children(
						`${named(spots.map(({ name }) => name))} both wrote about ${label}. Pick what you want done.`,
					)
			: null,
		top.length > 0
			? h.ul
					.key("comments")
					.attr("aria-label", "Comments")
					.children(top.map((entry) => comment(h, data, { room, view }, entry, emit)))
			: null,
		live.length > 0
			? h.ul
					.key("live")
					.attr("aria-label", "Being written now")
					.children(live.map((draft) => writing(h, draft)))
			: null,
		h.p
			.key("heard")
			.attrs({ "data-slot": "shared-heard", role: "status" })
			.children(live.length > 0 ? `${named(live.map(({ name }) => name))} is writing.` : ""),
	];
}

export function sharedAudience<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const room = data.shared;
	const view = room?.view;
	if (!room || !view) return null;
	if (!view.open)
		return h.p
			.attr("data-slot", "review-audience")
			.children(`${room.role === "owner" ? "You" : view.owner.name} closed this review.`);
	const answering = view.comments.find(({ id }) => id === room.answering);
	const link = (name: string, label: string) =>
		h.button
			.attrs({ type: "button", "data-slot": "review-link" })
			.on("click", () => emit({ name }))
			.children(label);
	return h.div.attr("data-slot", "shared-audience").children(
		room.paused === null
			? h.p.children(
					h.span.attrs({ "data-slot": "shared-live-dot", "aria-hidden": "true" }),
					`Live with ${named(audience(room))}`,
				)
			: h.p
					.attr("role", "status")
					.children(
						renderIcon(h, "lock", { size: 13 }),
						room.paused === "draft"
							? "Only you can see your draft. "
							: `This is now for ${named(audience(room))}. `,
						link("shared-resume", "Share it live"),
					),
		room.paused === null && room.live.some(({ mine }) => !mine)
			? link("shared-quiet", room.quiet ? "Show drafts" : "Hide drafts")
			: null,
		answering
			? h.p.children(
					`Replying to ${answering.name}. `,
					h.button
						.attrs({ type: "button", "data-slot": "review-link" })
						.on("click", () => emit({ name: "shared-reply", value: answering.id }))
						.children("Stop"),
				)
			: null,
	);
}

export function sharedActions<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const room = data.shared;
	const view = room?.view;
	if (!room || !view) return null;
	if (room.sending)
		return h.p
			.attrs({ "data-slot": "review-audience", role: "status" })
			.children(`Your reply goes out when ${view.owner.name}’s computer is back.`);
	const picked = pickedIn(room).length;
	const { newer } = room;
	return [
		room.problem
			? h.p
					.key("problem")
					.attrs({ "data-slot": "review-message", role: "status" })
					.children(room.problem)
			: null,
		newer
			? h.div
					.key("newer")
					.attr("data-slot", "review-send")
					.children(
						h.button
							.attrs({ type: "button" })
							.on("click", () => emit({ name: "shared-newer", value: newer }))
							.children("Show everyone the new version"),
					)
			: null,
		room.role === "owner" && picked > 0 && !newer
			? h.div
					.key("apply")
					.attr("data-slot", "review-send")
					.children(
						h.button
							.attrs({ type: "button", ...(data.send === "idle" ? {} : { disabled: "" }) })
							.on("click", () => emit({ name: "shared-apply" }))
							.children(
								data.send === "idle"
									? `Apply ${picked === 1 ? "1 comment" : `${picked} comments`}`
									: "Sending…",
							),
					)
			: null,
	];
}
