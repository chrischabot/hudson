import type * as Html from "@effect/ui/html/Html";
import { renderIcon } from "@hudson/ui";
import { type ReviewViewData, sharedPlace } from "../review/model.ts";
import type { ReviewEmit } from "../review/panel-view.ts";
import { face } from "./face.ts";
import { present } from "./sheet.ts";
import { named } from "./words.ts";

const STATES = { invited: "Invited", opened: "Looking", answered: "Replied", removed: "" } as const;

export function sharePill<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const { share } = data;
	return share === null
		? null
		: h.button
				.key("share")
				.attrs({
					type: "button",
					"data-slot": "review-pill",
					"aria-expanded": share.open ? "true" : "false",
					"aria-haspopup": "dialog",
				})
				.on("click", () => emit({ name: "share" }))
				.children(renderIcon(h, "external-link", { size: 15 }), "Share");
}

function field<Msg>(
	h: Html.H<Msg>,
	{
		focus,
		label,
		name,
		value,
	}: {
		readonly label: string;
		readonly name: string;
		readonly value: string;
		readonly focus?: string;
	},
	emit: ReviewEmit<Msg>,
) {
	return h.input
		.attrs({
			type: "text",
			"aria-label": label,
			placeholder: label,
			autocomplete: "off",
			...(focus ? { "data-review-focus": focus } : {}),
		})
		.value(value)
		.on("input", (event) => emit({ name, value: event.value }));
}

const strong = <Msg>(h: Html.H<Msg>, label: string, enabled: boolean, onPress: Msg) =>
	h.button
		.attrs({ type: "button", "data-slot": "share-send", ...(enabled ? {} : { disabled: "" }) })
		.on("click", () => onPress)
		.children(label);

export function shareSheet<Msg>(h: Html.H<Msg>, data: ReviewViewData, emit: ReviewEmit<Msg>) {
	const { share, shared } = data;
	if (!share?.open) return null;
	const { me, picked } = share;
	const managing = sharedPlace(data.place.source) !== null;
	const now = present(data);
	const nameOf = (keys: readonly string[]) =>
		named(
			keys.flatMap((key) => me.people.find((one) => one.key === key)?.name.split(" ")[0] ?? []),
		);
	const added = picked.filter((key) => !now.includes(key));
	const removed = now.filter((key) => !picked.includes(key));
	const verb = !managing
		? picked.length === 0
			? "Choose who to ask"
			: `Send to ${picked.length > 3 ? `${picked.length} people` : nameOf(picked)}`
		: [
				...(added.length > 0 ? [`Add ${nameOf(added)}`] : []),
				...(removed.length > 0
					? [`${added.length > 0 ? "remove" : "Remove"} ${nameOf(removed)}`]
					: []),
			].join(" and ") || "Done";
	const stateOf = (key: string) => {
		const person = shared?.view?.people.find((one) => one.key === key);
		return person === undefined
			? ""
			: shared?.unsent.includes(key)
				? "Sending…"
				: person.here
					? "Here now"
					: STATES[person.state];
	};
	const needsName = me.name === "";
	return h.section
		.attrs({
			"data-slot": "share-sheet",
			role: "dialog",
			"aria-label": `Share ${data.artifact?.title ?? "this"}`,
			tabindex: "-1",
			"data-review-focus": "share",
		})
		.children(
			h.h2.children(h.strong.children("Share"), ` ${data.artifact?.title ?? ""}`),
			needsName
				? [
						h.p.children("What should they call you?"),
						field(h, { label: "Your name", name: "share-name", value: share.name }, emit),
						field(h, { label: "Your email", name: "share-address", value: share.address }, emit),
						strong(
							h,
							"Continue",
							share.name.trim() !== "" && share.address.trim() !== "",
							emit({ name: "share-introduce" }),
						),
					]
				: [
						me.people.length > 0
							? h.ul.attr("aria-label", "People").children(
									me.people.map(({ address, key, name }) =>
										h.li.key(key).children(
											h.button
												.attrs({
													type: "button",
													role: "checkbox",
													"aria-checked": picked.includes(key) ? "true" : "false",
													title: address,
												})
												.on("click", () => emit({ name: "share-pick", value: key }))
												.children(
													face(h, { key, name }, 26),
													h.span.children(name),
													h.small.children(stateOf(key)),
													h.i
														.attr("aria-hidden", "true")
														.children(renderIcon(h, "check", { size: 13 })),
												),
										),
									),
								)
							: null,
						share.adding !== null || me.people.length === 0
							? h.div.attr("data-slot", "share-add").children(
									h.p.children(
										"Ask them for their card and paste it here. ",
										h.button
											.attrs({ type: "button", "data-slot": "review-link" })
											.on("click", () => emit({ name: "share-copy" }))
											.children(share.copied ? "Your card is copied" : "Copy yours"),
									),
									field(
										h,
										{
											label: "Their card",
											name: "share-card",
											value: share.adding ?? "",
											focus: "card",
										},
										emit,
									),
									h.button
										.attrs({
											type: "button",
											"data-slot": "review-link",
											...((share.adding ?? "").trim() === "" ? { disabled: "" } : {}),
										})
										.on("click", () => emit({ name: "share-meet" }))
										.children("Add them"),
								)
							: h.button
									.attrs({ type: "button", "data-slot": "review-link" })
									.on("click", () => emit({ name: "share-add" }))
									.children("Someone else…"),
						managing
							? null
							: h.textarea
									.attrs({
										rows: "2",
										"aria-label": "What should they look at?",
										placeholder: "What should they look at?",
									})
									.value(share.note)
									.on("input", ({ value }) => emit({ name: "share-note", value })),
						h.div.attr("data-slot", "share-foot").children(
							managing && shared?.view?.open
								? h.button
										.attrs({ type: "button", "data-slot": "review-link" })
										.on("click", () => emit({ name: "shared-close" }))
										.children("Close the review")
								: null,
							strong(
								h,
								share.busy ? "Sending…" : verb,
								!share.busy && (managing || picked.length > 0),
								emit({
									name: managing && added.length + removed.length === 0 ? "share" : "share-send",
								}),
							),
						),
					],
			share.message ? h.p.attr("role", "alert").children(share.message) : null,
		);
}
