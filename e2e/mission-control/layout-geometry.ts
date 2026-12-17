type Side = "left" | "right" | "top" | "bottom" | "cx" | "cy" | "width" | "height";
export type Target = readonly [
	name: string,
	selector: string,
	side: Side,
	expected: number,
	how?: "ink" | undefined,
	index?: number,
];

export const measure = (targets: readonly Target[]) =>
	targets.map(([name, selector, side, expected, how, index = 0]) => {
		const element = [...document.querySelectorAll(selector)].filter((found) =>
			found.checkVisibility(),
		)[index];
		if (!element) return { name, expected, here: Number.NaN };
		const range = document.createRange();
		range.selectNodeContents(element);
		const box = (how === "ink" ? range : element).getBoundingClientRect();
		const sides = {
			cx: box.left + box.width / 2,
			cy: box.top + box.height / 2,
			left: box.left,
			right: box.right,
			top: box.top,
			bottom: box.bottom,
			width: box.width,
			height: box.height,
		};
		return { name, expected, here: Math.round(sides[side] * 10) / 10 };
	});

export const slot = (...names: readonly string[]) =>
	names.map((name) => `[data-slot="${name}"]`).join(" ");
const HEADER = slot("inbox-header");
export const LIST: readonly Target[] = [
	["paper left", "main", "left", 279],
	["paper right", "main", "right", 1607],
	["paper top", "main", "top", 25],
	["paper bottom", "main", "bottom", 995],
	["brand", `${slot("sidebar-header")} > :first-child`, "cy", 61],
	["search top", "[data-rail-search]", "top", 91],
	["search left", "[data-rail-search]", "left", 16],
	["search right", "[data-rail-search]", "right", 254],
	["selected page top", '[data-slot="sidebar"] [aria-current="page"]', "top", 139],
	["selected page height", '[data-slot="sidebar"] [aria-current="page"]', "height", 34],
	["back", `${HEADER} ${slot("inbox-icon-button")}`, "cx", 344],
	["forward", `${HEADER} ${slot("inbox-icon-button")}`, "cx", 376, undefined, 1],
	["title left", `${HEADER} h1`, "left", 404, "ink"],
	["title middle", `${HEADER} h1`, "cy", 61],
	["actions right", slot("inbox-header-actions"), "right", 1575],
	["first tab left", slot("inbox-tab"), "left", 330, "ink"],
	["tabs middle", slot("inbox-tab"), "cy", 123, "ink"],
	["tab rule", slot("inbox-tabs"), "bottom", 146],
	["tab rule left", slot("inbox-tabs"), "left", 301],
	["tab rule right", slot("inbox-tabs"), "right", 1571],
	["settings", slot("sidebar-footer", "button"), "cy", 978, undefined, 1],
	["first row", slot("inbox-row"), "cy", 188],
	["second row", slot("inbox-row"), "cy", 238, undefined, 1],
	["tenth row", slot("inbox-row"), "cy", 638, undefined, 9],
	["unread dot", slot("inbox-dot"), "cx", 319],
	["mark left", slot("inbox-row", "inbox-mark"), "left", 329],
	["mark right", slot("inbox-row", "inbox-mark"), "right", 354],
	["name left", slot("inbox-row", "inbox-actor"), "left", 369, "ink"],
	["subject left", slot("inbox-subject"), "left", 596, "ink"],
	["status left", slot("inbox-status"), "left", 1224, "ink"],
	["bars left", `${slot("inbox-priority")} svg`, "left", 1441],
	["bars right", `${slot("inbox-priority")} svg`, "right", 1462],
	["age right", slot("inbox-age"), "right", 1571, "ink"],
];
export const CARD: readonly Target[] = [
	["header rule", HEADER, "bottom", 97],
	["column left", slot("inbox-article"), "left", 414],
	["column right", slot("inbox-article"), "right", 1356],
	["title middle", `${slot("inbox-article")} h1`, "cy", 145],
	["card left", slot("inbox-card"), "left", 414],
	["author mark", slot("inbox-byline", "inbox-mark"), "cx", 451],
	["author left", `${slot("inbox-byline")} strong`, "left", 476, "ink"],
	["question left", slot("inbox-question"), "left", 438, "ink"],
	["preview left", slot("inbox-poster"), "left", 437],
	["preview width", slot("inbox-poster"), "width", 268],
	["dock top", slot("inbox-dock"), "top", 876],
	["dock bottom", slot("inbox-dock"), "bottom", 927],
	["dock middle", slot("inbox-dock"), "cx", 885],
	["answer height", slot("inbox-primary"), "height", 41],
];
export const BESIDE: readonly Target[] = [
	["column left", slot("inbox-article"), "left", 329],
	["column right", slot("inbox-article"), "right", 831],
	["pane left", slot("review-root"), "left", 878],
	["pane right", slot("review-root"), "right", 1593],
	["pane top", slot("review-root"), "top", 111],
	["name line", `${slot("review-root", "review-bar")} strong`, "cy", 139.5],
	["device line", slot("review-root", "review-devices"), "cy", 193],
	["page left", slot("review-stage"), "left", 897],
	["page right", slot("review-stage"), "right", 1573],
	["page top", slot("review-stage"), "top", 237],
	["mode switch", slot("review-modes"), "cx", 1235],
	["mode switch height", slot("review-modes"), "height", 42],
];
export const FULL: readonly Target[] = [
	["back pill middle", slot("review-back"), "cy", 33],
	["stage left", slot("review-stage"), "left", 19],
	["stage right", slot("review-stage"), "right", 1613],
	["stage top", slot("review-stage"), "top", 78],
	["stage bottom", slot("review-stage"), "bottom", 1001],
	["mode switch", slot("review-modes"), "cx", 816],
	["mode switch middle", slot("review-modes"), "cy", 967],
];
export const COMMENTS: readonly Target[] = [
	["stage left", slot("review-stage"), "left", 19],
	["stage right", slot("review-stage"), "right", 1210],
	["panel left", slot("review-panel"), "left", 1229],
	["panel right", slot("review-panel"), "right", 1613],
	["panel top", slot("review-panel"), "top", 78],
	["panel bottom", slot("review-panel"), "bottom", 1001],
	["mode switch", slot("review-modes"), "cx", 614],
];

const SHEET = '[data-slot="share-sheet"]';
export const SHARE: readonly Target[] = [
	["sheet width", SHEET, "width", 435],
	["sheet top", SHEET, "top", 60],
	["title middle", `${SHEET} h2`, "cy", 87],
	["first person", `${SHEET} li`, "cy", 129],
	["second person", `${SHEET} li`, "cy", 171, undefined, 1],
	["third person", `${SHEET} li`, "cy", 213, undefined, 2],
	["face", `${SHEET} li ${slot("shared-face")}`, "width", 26],
	["send height", slot("share-send"), "height", 37],
];
export const SAID: readonly Target[] = [
	["card left", slot("review-note"), "left", 1248],
	["card right", slot("review-note"), "right", 1594],
	["card height", slot("review-note"), "height", 87],
	["pin", `${slot("review-pin")}[data-shared]`, "width", 36],
	["composer left", slot("review-composer"), "left", 1248],
	["composer right", slot("review-composer"), "right", 1594],
	["composer height", slot("review-composer"), "height", 105],
];
export const strays = (rows: ReturnType<typeof measure>, allowed = 3) =>
	rows
		.filter(({ expected, here }) => !(Math.abs(expected - here) <= allowed))
		.map(({ expected, here, name }) => `${name}: ${here}, expected ${expected}`);
