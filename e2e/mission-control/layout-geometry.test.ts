import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { keepEvidence } from "./evidence.ts";
import {
	BESIDE,
	CARD,
	COMMENTS,
	FULL,
	LIST,
	measure,
	slot,
	type Target,
} from "./layout-geometry.ts";
import { PROFILE, PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, studio } from "./studio.ts";

const TITLES = [
	["Test dashboard", "The test dashboard is ready. Merge it?"],
	[
		"Old share links",
		"Old links now open the moved files. Turn it on for everyone or keep testing?",
	],
	["Can I turn on batched moves for every team tonight?", "The 60,000 file test passed. Go?"],
	["Sign in with a work account", "Work sign-in is built. Turn it on for everyone?"],
	[
		"Question about moving",
		"Will the links our clients have still open after the move is finished?",
	],
	[
		"Old file dates after a move",
		"Ship the date fix now, or hold it until shared drives work as well?",
	],
	["Launch email", "The second one is great. Can you read the rest before it goes out today?"],
	["A second destination", "Small moves work. Large ones stall in the second hour. Keep going?"],
	["Team pricing", "Per person, or one flat price per team?"],
] as const;

const ENTRY_FROM = 138;
const ENTRY: readonly (readonly [frame: number, x: number])[] = [
	[139, 605],
	[141, 592],
	[144, 578],
	[147, 568],
	[150, 563],
	[153, 560],
	[156, 558],
	[159, 558],
];
const REST = 558;
const LATE = 3;
const enters = (frames: readonly number[]) => {
	const article = document.querySelector('[data-slot="inbox-article"]');
	const [motion] = article?.getAnimations() ?? [];
	if (!article || !motion) return [];
	motion.pause();
	const seen = frames.map((at) => {
		motion.currentTime = (at * 1000) / 60;
		return new DOMMatrix(getComputedStyle(article).transform).m41;
	});
	motion.finish();
	return seen;
};
const PAINT: Readonly<Record<string, readonly (readonly [string, number, number, string])[]>> = {
	list: [
		["base", 206, 600, "FAFAF8"],
		["paper", 311, 680, "FEFEFE"],
	],
	full: [["stage", 1439, 880, "E8E7EA"]],
	comments: [["wash", 1145, 897, "DEE2E8"]],
};
const levels = async ({
	picture,
	spots,
}: {
	picture: string;
	spots: (readonly [number, number])[];
}) => {
	const bytes = Uint8Array.from(atob(picture), (char) => char.charCodeAt(0));
	const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
	const surface = new OffscreenCanvas(image.width, image.height).getContext("2d");
	surface?.drawImage(image, 0, 0);
	return spots.map(([x, y]) => [...(surface?.getImageData(x, y, 1, 1).data ?? [])].slice(0, 3));
};

test("the Inbox, the card, the dock and the previews sit at the reference layout geometry", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(
		clean,
		studio({ revised: { time: "THU", note: "" }, results: [] }).reply,
	);
	const { ask, host } = morning;
	await host.call("inference.profile.update", {
		profileId: PROFILE,
		label: "robin@example.com",
		defaultProfile: true,
	});
	const built = await buildDashboard(morning);
	await ask("fieldnotes", "move", "The move dashboard is built. Merge it?", ["Merge it"], {
		recommendation: "Merge it",
		card: {
			title: "Move dashboard",
			context: [
				"The first page shows files moved, the time left and the links still being rewritten.",
			],
			evidence: [{ label: "Move dashboard", outcome: "passed", artifact: built.digest }],
		},
	});
	for (const [index, [title, question]] of TITLES.entries())
		await ask(index % 2 ? "finance" : "fieldnotes", `ask-${index}`, question, ["Yes", "Not yet"], {
			recommendation: "Yes",
			card: { title },
		});
	const { page } = await chromeRoom(clean, host, PROJECTS.finance.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.locator(slot("inbox-row")).nth(9).waitFor();
	const steps: { at: string; expected: unknown; observed: unknown }[] = [];
	const look = async (at: string, targets: readonly Target[]) => {
		await page.waitForTimeout(600);
		const picture = await page.screenshot({ path: `out/mission-control/look/layout-${at}.png` });
		const spots = PAINT[at] ?? [];
		const painted = await page.evaluate(levels, {
			picture: picture.toString("base64"),
			spots: spots.map(([, x, y]) => [x, y] as const),
		});
		const faded = spots.flatMap(([name, , , hex], index) =>
			[0, 2, 4].flatMap((start, channel) => {
				const want = Number.parseInt(hex.slice(start, start + 2), 16);
				const here = painted[index]?.[channel] ?? Number.NaN;
				return Math.abs(want - here) <= 6 ? [] : [{ name: `${name} color`, expected: want, here }];
			}),
		);
		const seen = await page.evaluate(measure, targets);
		steps.push({
			at,
			expected: "within 3 px of the reference layout",
			observed: { seen, painted },
		});
		const off = seen.filter(({ expected, here }) => !(Math.abs(expected - here) <= 3));
		return [...off, ...faded].map((row) => ({ at, ...row }));
	};
	const off = [...(await look("list", LIST))];
	await page.getByRole("button", { name: "Move dashboard", exact: true }).click();
	const frames = ENTRY.flatMap(([frame]) =>
		Array.from({ length: LATE * 2 + 1 }, (_, index) =>
			Math.max(0, frame - ENTRY_FROM + index - LATE),
		),
	);
	const entry = await page.evaluate(enters, frames);
	steps.push({ at: "entry", expected: "within 3 frames of the reference curve", observed: entry });
	for (const [index, [frame, targetX]] of ENTRY.entries()) {
		const near = entry.slice(index * (LATE * 2 + 1), (index + 1) * (LATE * 2 + 1));
		const right = Math.max(...near) + 1;
		const left = Math.min(...near) - 1;
		if (!(targetX - REST <= right && targetX - REST >= left))
			off.push({
				at: "entry",
				name: `frame ${frame}`,
				expected: targetX - REST,
				here: near[LATE] ?? 0,
			});
	}
	await page.locator(slot("inbox-dock")).waitFor();
	off.push(...(await look("card", CARD)));
	const answer = page.locator(slot("inbox-primary"));
	const resting = await answer.boundingBox();
	await answer.hover();
	await page.waitForTimeout(500);
	const moved = await answer.boundingBox();
	if (Math.abs((moved?.x ?? 0) - (resting?.x ?? 0)) > 1)
		off.push({ at: "dock", name: "answer", expected: resting?.x ?? 0, here: moved?.x ?? 0 });
	await page.getByRole("button", { name: "Open Move dashboard beside this" }).click();
	await page.locator(slot("review-root")).waitFor();
	off.push(...(await look("beside", BESIDE)));
	await page.getByRole("button", { name: "Full screen" }).click();
	off.push(...(await look("full", FULL)));
	await page.getByRole("button", { name: "Comment", exact: true }).click();
	off.push(...(await look("comments", COMMENTS)));
	keepEvidence(
		{ run: "layout-geometry", kind: "scripted", cases: [], steps },
		off.length ? "failed" : "passed",
	);
	expect(off).toEqual([]);
}, 120_000);
