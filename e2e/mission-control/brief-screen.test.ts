import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { firstBrief, GOAL, openStudio, STUDIO_NAMES, studio, studioScope } from "./village.ts";

const { fieldnotes: beyond } = PROJECTS;

const focusedName = (page: Page) =>
	page.evaluate(() => {
		const at = document.activeElement;
		return at?.getAttribute("aria-label") ?? at?.textContent ?? "";
	});

async function studioMorning(clean: AsyncDisposableStack) {
	const calls = new Map<string, Record<string, unknown>>();
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) => {
				if (role !== "manager") return undefined;
				for (const [words, args] of calls)
					if (turn.text.includes(words) && turn.output(words) === undefined)
						return tool("brief_update", words, args);
				return undefined;
			},
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const developments = async () =>
		((await host.call("inbox.list", {})) as unknown as { readonly developments: number })
			.developments;
	const tell = async (words: string, args: Record<string, unknown>, expected: number) => {
		calls.set(words, { ...args, detail: JSON.stringify(args.detail) });
		await host.call("thread.submit", { thread: beyond.manager, text: words });
		await until(async () => ((await developments()) === expected ? true : undefined), 60_000);
	};
	const made = await openStudio(morning);
	const { cottage, village } = firstBrief(made);
	await tell("Describe the cottage", cottage, 2);
	await tell("Describe the village", village, 4);
	return { ...morning, made, tell };
}

test("MC51 J73 J77 the owner reads the brief with nothing to decide, walks down to one cottage and its people, and comes back to the same line", async () => {
	await using clean = new AsyncDisposableStack();
	const { host } = await studioMorning(clean);
	const { page } = await chromeRoom(clean, host, beyond.manager);
	await page.goto(new URL("/needs-you", page.url()).href);
	const main = page.getByRole("main");
	const lead = main.getByRole("region", { name: "How Beyond is going" });
	await lead
		.getByText(
			"The village is easier to find your way around. 8 of 10 agent runs found the square, up from 5.",
		)
		.waitFor();
	expect(await main.getByRole("tab", { name: "Needs you" }).textContent()).toBe("Needs you");
	expect(await everyWay(page, "inbox with a brief")).toEqual([]);
	await lead.getByRole("button", { name: "3 more to know" }).click();
	const brief = main.getByRole("article", { name: "What changed" });
	await brief.getByText("Oren, the storyteller’s idea:").waitFor();
	expect(await brief.getByText("No person has tried this yet.").count()).toBe(1);
	const terrain = brief.getByRole("article").filter({ hasText: "landscape budget" });
	await terrain.getByRole("button", { name: "How we know" }).click();
	await terrain.getByText("Still running.").waitFor();
	expect(await everyWay(page, "brief")).toEqual([]);
	await page.keyboard.press("Tab");

	const explore = brief.getByRole("button", { name: "Explore The healer’s cottage" }).last();
	await explore.focus();
	await page.keyboard.press("Enter");
	const place = main.getByRole("article", { name: "The healer’s cottage" });
	await place.getByText(GOAL).waitFor();
	const trail = main.getByRole("navigation", { name: "Where you are" });
	expect(await trail.textContent()).toMatch(
		/Brief\s*›\s*Beyond\s*›\s*Buildings\s*›\s*The healer’s cottage/u,
	);
	await place.getByText("Captured from a running version").waitFor();
	expect(await everyWay(page, "place")).toEqual([]);

	await place.getByRole("button", { name: "Watch The moment they pass it" }).click();
	const recording = page.frameLocator('iframe[data-slot="review-frame"]');
	await recording.getByText("12 s, 38 m away").waitFor();
	await page.keyboard.press("Escape");
	await place.getByText(GOAL).waitFor();
	await until(async () =>
		(await focusedName(page)) === "Watch The moment they pass it" ? true : undefined,
	);
	expect(new URL(page.url()).searchParams.has("preview")).toBe(false);

	await place.getByRole("button", { name: "Compare In September" }).click();
	await place.getByRole("button", { name: "Compare From the road" }).click();
	await page.locator('iframe[title="In September"]').waitFor();
	await page.locator('iframe[title="From the road"]').waitFor();
	await page.keyboard.press("Escape");

	await place.getByRole("button", { name: "See the work of Mira" }).click();
	await page.waitForURL((url) => url.pathname.startsWith("/t/"));
	await page.getByText("Design the healer’s cottage").first().waitFor();
	await page
		.getByRole("navigation", { name: "Back to Inbox" })
		.getByRole("button", { name: "Inbox" })
		.click();
	await place.getByText(GOAL).waitFor();
	await until(async () =>
		(await focusedName(page)) === "See the work of Mira" ? true : undefined,
	);

	await page.reload();
	await place.getByText(GOAL).waitFor();
	await trail.getByRole("button", { name: "Beyond" }).click();
	await brief.getByText("landscape budget").waitFor();
	expect(new URL(page.url()).searchParams.get("brief")).toBe(studioScope);
	await brief.getByRole("button", { name: "Mark all this as read" }).click();
	await main.getByRole("heading", { name: "Inbox" }).waitFor();
	await lead.waitFor({ state: "detached" });
}, 240_000);
