import type * as Html from "@effect/ui/html/Html";
import { Banner, renderIcon } from "@hudson/ui";
import type { WorkspaceViewCallbacks } from "./types.ts";

export const wayBack = <Msg>(
	h: Html.H<Msg>,
	returnHref: string | undefined,
	callbacks: Pick<WorkspaceViewCallbacks<Msg>, "onNavigate">,
) =>
	returnHref === undefined
		? null
		: h.nav.attrs({ "aria-label": "Back to Inbox", "data-slot": "thread-return" }).children(
				h.button
					.attrs({ type: "button", title: "Back to Inbox (Esc)" })
					.on("click", () => callbacks.onNavigate(returnHref))
					.children(renderIcon(h, "chevron-left", { size: 16 }), "Inbox"),
				h.span.attr("aria-hidden", "true").children("/"),
			);

export const openingRoom = <Msg>(
	h: Html.H<Msg>,
	options: {
		readonly title: string;
		readonly problem: string | undefined;
		readonly returnHref: string | undefined;
		readonly callbacks: Pick<WorkspaceViewCallbacks<Msg>, "onNavigate">;
	},
) =>
	h.section
		.attrs({
			"data-slot": "thread-screen",
			"aria-busy": options.problem === undefined ? "true" : "false",
		})
		.children(
			h.header
				.attr("data-slot", "thread-header")
				.children(
					wayBack(h, options.returnHref, options.callbacks),
					h.h1.attr("data-slot", "thread-title").children(options.title),
				),
			options.problem === undefined ? null : Banner(h, { tone: "warning", title: options.problem }),
		);
