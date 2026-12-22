import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Badge, renderIcon } from "@hudson/ui";
import { sharedPins } from "../shared/pins.ts";
import { sharePill, shareSheet } from "../shared/sheet-view.ts";
import { hueOf } from "../shared/words.ts";
import { glyph } from "./glyphs.ts";
import { PreviewFrameMount, PreviewStageMount } from "./link.ts";
import { FRAME_KEY, type ReviewDevice, type ReviewViewData, returnedJob, staged } from "./model.ts";
import { type ReviewEmit, reviewPanel } from "./panel-view.ts";

const DEVICE_NAMES: readonly (readonly [ReviewDevice, string])[] = [
	["desktop", "Desktop size"],
	["tablet", "Tablet size"],
	["phone", "Phone size"],
];

function stage<Msg>(
	h: Html.H<Msg>,
	data: ReviewViewData,
	key: keyof typeof FRAME_KEY,
	url: string | null,
) {
	const { artifact, device } = data;
	const commenting = key === "now" && data.place.mode === "comment" && data.place.view === "full";
	const job = returnedJob(data);
	const notes = data.notes.filter((note) => note.digest === data.place.digest);
	return h.div
		.key(`stage-${key}`)
		.attrs({
			"data-slot": "review-stage",
			"data-device": device,
			"data-actual": data.actual ? "true" : "false",
			"data-commenting": commenting ? "true" : "false",
		})
		.onMount(PreviewStageMount({}))
		.children(
			data.before
				? h.span.attr("data-slot", "review-side").children(data.names[key === "now" ? 1 : 0])
				: null,
			url === null
				? h.p
						.attrs({ "data-slot": "review-quiet", role: "status" })
						.children(
							data.shared?.state === "gone"
								? "This review isn’t open to you anymore."
								: data.shared?.state === "offline"
									? "Waiting for their computer. The page comes back by itself."
									: data.status === "unavailable"
										? "This version is no longer available."
										: data.status === "failed"
											? "This couldn’t be opened."
											: data.status === "ready" && artifact?.kind === "file"
												? `${artifact.name} can’t be shown here. Open the conversation to get the file.`
												: "Opening…",
						)
				: h.iframe
						.key(url)
						.attrs({
							src: url,
							title: data.place.against
								? data.names[key === "now" ? 1 : 0]
								: `${artifact?.title ?? "Preview"}${key === "before" ? ", before the changes" : ""}`,
							sandbox: "allow-scripts",
							referrerpolicy: "no-referrer",
							"data-slot": "review-frame",
						})
						.onMount(PreviewFrameMount({ key: FRAME_KEY[key] })),
			key === "now"
				? h.div.attr("data-slot", "review-marks").children(
						commenting ? h.div.attr("data-slot", "review-catch") : null,
						h.div.attrs({ "data-slot": "review-aim", hidden: "" }).children(h.span),
						data.place.view === "full" && data.panel
							? [
									...(job?.changes ?? []).map(
										(change) => [change.noteId, String(change.number)] as const,
									),
									...notes.map((note, index) => [note.noteId, String(index + 1)] as const),
								]
									.filter(([id]) => id !== data.composer.noteId)
									.map(([id, text]) =>
										h.span
											.key(id)
											.attrs({
												"data-slot": "review-pin",
												"data-pin": id,
												"data-selected": data.selected === id ? "true" : "false",
												"aria-hidden": "true",
												hidden: "",
											})
											.children(text),
									)
							: null,
						sharedPins(data).map(({ author, id, kind, name }) =>
							kind !== "pointer" && !(data.place.view === "full" && data.panel)
								? null
								: h.span
										.key(id)
										.attrs({
											"data-slot": kind === "pointer" ? "shared-pointer" : "review-pin",
											"data-pin": id,
											"data-shared": kind,
											"data-selected": data.selected === id ? "true" : "false",
											"aria-hidden": "true",
											hidden: "",
										})
										.style({ "--hue": String(hueOf(author)) })
										.children(
											kind === "pointer" ? h.b.children(name) : name.slice(0, 1).toUpperCase(),
										),
						),
						data.composer.anchor
							? h.span
									.key("composer")
									.attrs({
										"data-slot": "review-pin",
										"data-pin": "composer",
										"data-draft": "true",
										"aria-hidden": "true",
										hidden: "",
									})
									.children(renderIcon(h, "compose", { size: 14 }))
							: null,
					)
				: null,
		);
}

function rbtn<Msg>(
	h: Html.H<Msg>,
	emit: ReviewEmit<Msg>,
	ev: Parameters<ReviewEmit<Msg>>[0],
	attrs: Record<string, string>,
	...children: readonly View.Input<Msg>[]
) {
	return h.button
		.attrs({ type: "button", ...attrs })
		.on("click", () => emit(ev))
		.children(...children);
}

function pill<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly label: string;
		readonly onPress: Msg;
		readonly icon: ReturnType<typeof glyph<Msg>>;
		readonly pressed?: boolean;
		readonly count?: number;
	},
) {
	return h.button
		.attrs({
			type: "button",
			"data-slot": "review-pill",
			"aria-label": options.count ? `${options.label}, ${options.count}` : options.label,
			...(options.pressed === undefined
				? {}
				: { "aria-pressed": options.pressed ? "true" : "false" }),
		})
		.on("click", () => options.onPress)
		.children(
			options.icon,
			options.label,
			options.count
				? h.span.attr("data-slot", "review-count").children(String(options.count))
				: null,
		);
}

export function ReviewView<Msg>(
	h: Html.H<Msg>,
	options: { readonly data: ReviewViewData; readonly emit: ReviewEmit<Msg> },
) {
	const { data, emit } = options;
	const { place } = data;
	const side = place.view === "side";
	const title = data.artifact?.title ?? "Preview";
	const waiting = staged(data.notes, place.digest).length;
	const closeButton = rbtn(
		h,
		emit,
		{ name: "close" },
		{
			"data-slot": "review-round",
			"data-review-focus": "close",
			"aria-label": "Close the preview",
			title: "Close",
		},
		renderIcon(h, "close", { size: 17 }),
	).key("close");
	const tools = h.div
		.key("tools")
		.attr("data-slot", "review-tools")
		.children(
			h.div.attrs({ "data-slot": "review-devices", role: "group", "aria-label": "Size" }).children(
				DEVICE_NAMES.map(([device, label]) =>
					rbtn(
						h,
						emit,
						{ name: "device", value: device },
						{
							"aria-label": label,
							title: label,
							"aria-pressed": data.device === device ? "true" : "false",
						},
						glyph(h, device),
					).key(device),
				),
			),
			h.div
				.attr("data-slot", "review-route")
				.children(
					rbtn(
						h,
						emit,
						{ name: "reload" },
						{ "aria-label": "Reload this version", title: "Reload" },
						renderIcon(h, "refresh", { size: 14 }),
					),
					data.routes.length > 0
						? rbtn(
								h,
								emit,
								{ name: "menu", value: "routes" },
								{ "aria-expanded": data.menu === "routes" ? "true" : "false" },
								data.routes.find((entry) => entry.route === data.route)?.label ?? "Home",
								renderIcon(h, "chevron-down", { size: 13 }),
							)
						: h.span.children("Home"),
					data.menu === "routes"
						? h.div
								.attrs({ "data-slot": "review-menu", role: "group", "aria-label": "Pages" })
								.children(
									[{ label: "Home", route: "" }, ...data.routes].map(({ label, route }) =>
										rbtn(h, emit, { name: "route", value: route }, {}, label).key(route),
									),
								)
						: null,
				),
		);
	const praise =
		data.shared?.role === "guest" &&
		data.shared.view?.open &&
		!side &&
		waiting === 0 &&
		data.composer.text === ""
			? rbtn(
					h,
					emit,
					{ name: "shared-praise" },
					{ "data-slot": "review-pill", "data-praise": "true" },
					"Looks good",
				).key("praise")
			: null;
	const comments = pill(h, {
		label: returnedJob(data) ? "Changes" : "Comments",
		icon: glyph(h, "speech", 16),
		pressed: !side && data.panel,
		count: !side && data.panel ? 0 : waiting,
		onPress: emit({ name: "panel" }),
	}).key("comments");
	const others = data.versions.filter((version) => version.digest !== place.digest);
	const more = h.div
		.key("more")
		.attr("data-slot", "review-more")
		.children(
			rbtn(
				h,
				emit,
				{ name: "menu", value: "more" },
				{
					"data-slot": "review-round",
					"aria-label": "More",
					title: "More",
					"aria-expanded": data.menu === "more" ? "true" : "false",
				},
				renderIcon(h, "more-horizontal", { size: 17 }),
			),
			data.menu === "more"
				? h.div.attrs({ "data-slot": "review-menu", role: "group", "aria-label": "More" }).children(
						rbtn(
							h,
							emit,
							{ name: "actual" },
							{},
							data.actual ? "Fit to the window" : "Show actual size",
						),
						returnedJob(data)
							? rbtn(
									h,
									emit,
									{ name: "compare" },
									{},
									data.before ? "Show only this version" : "Compare with before",
								)
							: null,
						others.map((version) =>
							rbtn(
								h,
								emit,
								{ name: "version", value: version.digest },
								{},
								`Open version ${data.versions.indexOf(version) + 1} of ${data.versions.length}`,
							).key(version.digest),
						),
					)
				: null,
		);
	const view = pill(h, {
		label: side ? "Full screen" : "Side view",
		icon: glyph(h, side ? "expand" : "split", 16),
		onPress: emit({ name: "view", value: side ? "full" : "side" }),
	}).key("view");
	const modes = h.div
		.key("modes")
		.attrs({ "data-slot": "review-modes", role: "group", "aria-label": "Mode" })
		.children(
			(
				[
					["interact", "Interact", "pointer"],
					["comment", "Comment", "speech"],
				] as const
			).map(([mode, label, icon]) =>
				h.button
					.key(mode)
					.attrs({
						type: "button",
						"aria-pressed":
							place.mode === mode && (mode === "interact" || !side) ? "true" : "false",
					})
					.on("click", () => emit({ name: "mode", value: mode }))
					.children(glyph(h, icon, 17), label),
			),
		);
	const pins = sharedPins(data);
	return h.section
		.attrs({
			"data-slot": "review-root",
			"data-view": place.view,
			"data-panel": !side && data.panel ? "true" : "false",
			"data-compare": data.before ? "true" : "false",
			...(side ? {} : { role: "dialog", "aria-modal": "true" }),
			"aria-label": `${title} preview`,
		})
		.children(
			h.header.attr("data-slot", "review-bar").children(
				side
					? h.strong.children(title)
					: h.button
							.attrs({
								type: "button",
								"data-slot": "review-back",
								"aria-label": `Back from ${title}`,
							})
							.on("click", () => emit({ name: "close" }))
							.children(renderIcon(h, "chevron-left", { size: 16 }), h.span.children(title)),
				side ? null : tools,
				h.div.attr("data-slot", "review-actions").children(
					data.before && !side
						? h.button
								.attrs({
									type: "button",
									"data-slot": "review-pill",
									"aria-pressed": data.together ? "true" : "false",
									title: "What you do in one happens in both",
								})
								.on("click", () => emit({ name: "together" }))
								.children("Move together")
						: null,
					praise,
					side ? null : sharePill(h, data, emit),
					comments,
					view,
					more,
					closeButton,
				),
			),
			side ? tools : null,
			pins.length > 0
				? h.div
						.attrs({ "data-slot": "review-pin-summary" })
						.style({ display: "flex", alignItems: "center", gap: "6px" })
						.children(
							Badge(h, {
								variant: "secondary",
								children: `${pins.length} spatial pins`,
							}),
							...pins.slice(0, 6).map((pin, idx) =>
								h.button
									.key(pin.id)
									.attrs({
										type: "button",
										"data-slot": "review-pin-jump",
										"data-selected": String(data.selected === pin.id),
									})
									.on("click", () => emit({ name: "select", value: pin.id }))
									.children(`#${idx + 1}`),
							),
						)
				: null,
			h.div
				.key("body")
				.attr("data-slot", "review-body")
				.children(
					data.before ? stage(h, data, "before", data.before.url) : null,
					stage(h, data, "now", data.url),
					data.status === "failed"
						? h.button
								.attrs({ type: "button", "data-slot": "review-link" })
								.on("click", () => emit({ name: "retry" }))
								.children("Retry")
						: null,
					data.status === "ready" && data.artifact?.kind !== "file" ? modes : null,
				),
			!side && data.panel ? reviewPanel(h, data, emit) : null,
			side ? null : shareSheet(h, data, emit),
		);
}
