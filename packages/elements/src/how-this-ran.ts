import type * as Html from "@effect/ui/html/Html";
import { Button } from "@hudson/ui";

export function HowThisRan<Msg>(h: Html.H<Msg>, key: string, text: string) {
	const id = `ran-${key.replace(/\W/gu, "-")}`;
	return h.span.children(
		Button(h, { variant: "ghost", size: "icon", icon: "info", ariaLabel: "How this ran" }).attrs({
			title: "How this ran",
			popovertarget: id,
		}),
		h.div
			.attrs({ id, popover: "auto", "data-slot": "response-ran" })
			.children(text.split("\n").map((line) => h.p.children(line))),
	);
}
