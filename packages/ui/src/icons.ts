// SPDX-License-Identifier: ISC
// License: ISC. Static typed SVG geometry for Hudson UI icons (MIT/ISC Lucide-compatible viewBox 0 0 24 24).
import type * as Html from "@effect/ui/html/Html";

type IconNode =
	| { readonly tag: "path"; readonly d: string }
	| { readonly tag: "circle"; readonly cx: string; readonly cy: string; readonly r: string }
	| {
			readonly tag: "rect";
			readonly x: string;
			readonly y: string;
			readonly width: string;
			readonly height: string;
			readonly rx?: string | undefined;
	  }
	| {
			readonly tag: "line";
			readonly x1: string;
			readonly y1: string;
			readonly x2: string;
			readonly y2: string;
	  }
	| { readonly tag: "polyline"; readonly points: string }
	| { readonly tag: "polygon"; readonly points: string };

interface IconDefinition {
	readonly viewBox: "0 0 24 24";
	readonly rtlMirror: boolean;
	readonly nodes: readonly IconNode[];
}

const icon = (nodes: readonly IconNode[], rtlMirror = false): IconDefinition => ({
	viewBox: "0 0 24 24",
	rtlMirror,
	nodes,
});

const p = (d: string): IconNode => ({ tag: "path", d });
const c = (cx: string, cy: string, r: string): IconNode => ({ tag: "circle", cx, cy, r });
const r = (x: string, y: string, width: string, height: string, rx?: string): IconNode => ({
	tag: "rect",
	x,
	y,
	width,
	height,
	rx,
});
const l = (x1: string, y1: string, x2: string, y2: string): IconNode => ({
	tag: "line",
	x1,
	y1,
	x2,
	y2,
});
const pl = (points: string): IconNode => ({ tag: "polyline", points });
const pg = (points: string): IconNode => ({ tag: "polygon", points });

const ICON_REGISTRY = {
	bell: icon([
		p("M10.268 21a2 2 0 0 0 3.464 0"),
		p(
			"M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326",
		),
	]),
	salver: icon([p("M3 15h18"), p("M5 15a7 7 0 0 1 14 0"), p("M2 18h20"), l("12", "5", "12", "8")]),
	inbox: icon([
		pl("22 12 16 12 14 15 10 15 8 12 2 12"),
		p(
			"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
		),
	]),
	cup: icon([
		p("M17 8h1a4 4 0 1 1 0 8h-1"),
		p("M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"),
		l("6", "2", "6", "4"),
		l("10", "2", "10", "4"),
		l("14", "2", "14", "4"),
	]),
	"chevron-down": icon([p("m6 9 6 6 6-6")]),
	"chevron-up": icon([p("m18 15-6-6-6 6")]),
	"chevron-left": icon([p("m15 18-6-6 6-6")], true),
	"chevron-right": icon([p("m9 18 6-6-6-6")], true),
	close: icon([p("M18 6 6 18"), p("m6 6 12 12")]),
	check: icon([p("M20 6 9 17l-5-5")]),
	"check-circle": icon([c("12", "12", "10"), p("m9 12 2 2 4-4")]),
	"alert-circle": icon([
		c("12", "12", "10"),
		l("12", "8", "12", "12"),
		l("12", "16", "12.01", "16"),
	]),
	search: icon([c("11", "11", "8"), p("m21 21-4.3-4.3")]),
	terminal: icon([pl("4 17 10 11 4 5"), l("12", "19", "20", "19")]),
	"panel-right": icon([r("3", "3", "18", "18", "2"), l("15", "3", "15", "21")], true),
	"panel-bottom": icon([r("3", "3", "18", "18", "2"), l("3", "15", "21", "15")]),
	sidebar: icon([r("3", "3", "18", "18", "2"), l("9", "3", "9", "21")], true),
	folder: icon([
		p(
			"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
		),
	]),
	project: icon([
		r("3", "3", "7", "7", "1"),
		r("14", "3", "7", "7", "1"),
		r("14", "14", "7", "7", "1"),
		r("3", "14", "7", "7", "1"),
	]),
	thread: icon([p("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")]),
	host: icon([
		r("2", "3", "20", "8", "2"),
		r("2", "13", "20", "8", "2"),
		l("6", "7", "6.01", "7"),
		l("6", "17", "6.01", "17"),
	]),
	settings: icon([
		c("12", "12", "3"),
		p(
			"M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
		),
	]),
	copy: icon([
		r("9", "9", "13", "13", "2"),
		p("M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"),
	]),
	trash: icon([
		p("M3 6h18"),
		p("M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"),
		p("M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"),
	]),
	plus: icon([l("12", "5", "12", "19"), l("5", "12", "19", "12")]),
	minus: icon([l("5", "12", "19", "12")]),
	refresh: icon([
		p("M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"),
		p("M21 3v5h-5"),
		p("M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"),
		p("M8 16H3v5"),
	]),
	warning: icon([
		p("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"),
		l("12", "9", "12", "13"),
		l("12", "17", "12.01", "17"),
	]),
	info: icon([c("12", "12", "10"), l("12", "16", "12", "12"), l("12", "8", "12.01", "8")]),
	error: icon([
		pg("7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"),
		l("15", "9", "9", "15"),
		l("9", "9", "15", "15"),
	]),
	"external-link": icon(
		[
			p("M15 3h6v6"),
			p("M10 14 21 3"),
			p("M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"),
		],
		true,
	),
	upload: icon([
		p("M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"),
		pl("17 8 12 3 7 8"),
		l("12", "3", "12", "15"),
	]),
	send: icon([p("M12 19V5m-7 7 7-7 7 7")]),
	stop: icon([r("6", "6", "12", "12", "2")]),
	bolt: icon([p("M13 2 4 14h7l-1 8 10-12h-7l1-8Z")]),
	mic: icon([
		p("M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"),
		p("M19 10v2a7 7 0 0 1-14 0v-2"),
		l("12", "19", "12", "22"),
	]),
	lock: icon([r("3", "11", "18", "11", "2"), p("M7 11V7a5 5 0 0 1 10 0v4")]),
	shield: icon([
		p(
			"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
		),
	]),
	globe: icon([
		c("12", "12", "10"),
		p("M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"),
		l("2", "12", "22", "12"),
	]),
	"arrow-up": icon([p("m5 12 7-7 7 7"), l("12", "19", "12", "5")]),
	"arrow-down": icon([l("12", "5", "12", "19"), p("m19 12-7 7-7-7")]),
	"arrow-left": icon([p("m12 19-7-7 7-7"), l("19", "12", "5", "12")], true),
	"arrow-right": icon([l("5", "12", "19", "12"), p("m12 5 7 7-7 7")], true),
	menu: icon([l("4", "12", "20", "12"), l("4", "6", "20", "6"), l("4", "18", "20", "18")]),
	"more-horizontal": icon([c("12", "12", "1"), c("19", "12", "1"), c("5", "12", "1")]),
	"more-vertical": icon([c("12", "12", "1"), c("12", "5", "1"), c("12", "19", "1")]),
	clock: icon([c("12", "12", "10"), pl("12 6 12 12 16 14")]),
	calendar: icon([
		r("3", "4", "18", "18", "2"),
		l("16", "2", "16", "6"),
		l("8", "2", "8", "6"),
		l("3", "10", "21", "10"),
	]),
	file: icon([
		p("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"),
		pl("14 2 14 8 20 8"),
	]),
	code: icon([pl("16 18 22 12 16 6"), pl("8 6 2 12 8 18")]),
	pin: icon([
		l("12", "17", "12", "22"),
		p(
			"M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z",
		),
	]),
	filter: icon([pg("22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3")]),
	maximize: icon([
		pl("15 3 21 3 21 9"),
		pl("9 21 3 21 3 15"),
		l("21", "3", "14", "10"),
		l("3", "21", "10", "14"),
	]),
	minimize: icon([
		pl("4 14 10 14 10 20"),
		pl("20 10 14 10 14 4"),
		l("14", "10", "21", "3"),
		l("3", "21", "10", "14"),
	]),
	mail: icon([r("2", "4", "20", "16", "2"), p("m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7")]),
	activity: icon([pl("22 12 18 12 15 21 9 3 6 12 2 12")]),
	radio: icon([
		c("12", "12", "2"),
		p("M16.24 7.76a6 6 0 0 1 0 8.49"),
		p("M7.76 16.24a6 6 0 0 1 0-8.49"),
		p("M19.07 4.93a10 10 0 0 1 0 14.14"),
		p("M4.93 19.07a10 10 0 0 1 0-14.14"),
	]),
	"git-branch": icon([
		l("6", "3", "6", "15"),
		c("18", "6", "3"),
		c("6", "18", "3"),
		p("M18 9a9 9 0 0 1-9 9"),
	]),
	"rotate-ccw": icon([p("M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"), p("M3 3v5h5")]),
	compose: icon([
		p("M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"),
		p("M18.4 2.9a2 2 0 0 1 2.8 2.8L12.6 14.3 9 15l.8-3.6z"),
	]),
	sliders: icon([l("3", "7", "21", "7"), l("6", "12", "18", "12"), l("10", "17", "14", "17")]),
	return: icon([p("M19 6v5a3 3 0 0 1-3 3H5"), p("m9 10-4 4 4 4")]),
	"double-check": icon([p("m2 13 4 4L16 7"), p("m12 17 10-10")]),
	user: icon([c("12", "8", "4"), p("M5 20a7 7 0 0 1 14 0")]),
	star: icon([p("m12 2.5 2.9 6 6.6.9-4.8 4.6 1.2 6.6-5.9-3.2-5.9 3.2 1.2-6.6L2.5 9.4l6.6-.9z")]),
	bookmark: icon([p("m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z")]),
} as const satisfies Record<string, IconDefinition>;

export type IconName = keyof typeof ICON_REGISTRY;

export const ICON_NAMES = Object.keys(ICON_REGISTRY) as readonly IconName[];

interface IconProps {
	readonly size?: number | undefined;
	readonly className?: string | undefined;
	readonly label?: string | undefined;
	readonly mirrorInRtl?: boolean | undefined;
	readonly strokeWidth?: number | undefined;
}

function renderIconNode<Msg>(h: Html.H<Msg>, node: IconNode) {
	switch (node.tag) {
		case "path":
			return h.path.attr("d", node.d);
		case "circle":
			return h.circle.attrs({ cx: node.cx, cy: node.cy, r: node.r });
		case "rect":
			return node.rx === undefined
				? h.rect.attrs({ x: node.x, y: node.y, width: node.width, height: node.height })
				: h.rect.attrs({
						x: node.x,
						y: node.y,
						width: node.width,
						height: node.height,
						rx: node.rx,
					});
		case "line":
			return h.line.attrs({ x1: node.x1, y1: node.y1, x2: node.x2, y2: node.y2 });
		case "polyline":
			return h.polyline.attr("points", node.points);
		case "polygon":
			return h.polygon.attr("points", node.points);
	}
}

export function renderIcon<Msg>(h: Html.H<Msg>, name: IconName, props: IconProps = {}) {
	const definition = ICON_REGISTRY[name];
	const size = String(props.size ?? 16);
	const strokeWidth = String(props.strokeWidth ?? 1.65);
	const mirror = props.mirrorInRtl ?? definition.rtlMirror;
	let svg = h.svg.class("hudson-icon", props.className).attrs({
		viewBox: definition.viewBox,
		width: size,
		height: size,
		fill: "none",
		stroke: "currentColor",
		"stroke-width": strokeWidth,
		"stroke-linecap": "round",
		"stroke-linejoin": "round",
		"data-slot": "icon",
		"data-icon": name,
	});
	if (mirror) {
		svg = svg.attr("data-rtl-mirror", "true");
	}
	if (props.label !== undefined && props.label.length > 0) {
		svg = svg.attrs({ role: "img", "aria-label": props.label });
	} else {
		svg = svg.attr("aria-hidden", "true");
	}
	return svg.children(definition.nodes.map((node) => renderIconNode(h, node)));
}
