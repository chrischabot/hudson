import type * as Html from "@effect/ui/html/Html";

const GLYPHS = {
	desktop: ["M3 5h18v11H3z", "M9 20h6M12 16v4"],
	tablet: ["M6 3h12v18H6z", "M11 18h2"],
	phone: ["M8 3h8v18H8z", "M11 18h2"],
	split: ["M3 5h18v14H3z", "M12 5v14"],
	expand: ["M14 4h6v6M20 4l-7 7", "M10 20H4v-6M4 20l7-7"],
	pointer: ["m5 4 5 15 2.5-6.500L19 10z"],
	speech: ["M20 12a8 8 0 0 1-11.600 7.100L4 20l1-4.200A8 8 0 1 1 20 12z"],
	window: ["M3 5h18v14H3z", "M3 9h18"],
	reply: ["M9 13 4 8.500 9 4", "M4 8.500h9a7 7 0 0 1 7 7V19"],
	spot: ["M12 21s6-5.500 6-10a6 6 0 1 0-12 0c0 4.500 6 10 6 10z", "M12 11h.010"],
} as const;

export const glyph = <Msg>(h: Html.H<Msg>, name: keyof typeof GLYPHS, size = 18) =>
	h.svg
		.attrs({
			viewBox: "0 0 24 24",
			width: String(size),
			height: String(size),
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.5",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"aria-hidden": "true",
		})
		.children(GLYPHS[name].map((d) => h.path.attr("d", d)));
