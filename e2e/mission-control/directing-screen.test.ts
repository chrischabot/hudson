import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import {
	ANSWER,
	directedStudio,
	messagesTo,
	NEW_GOAL,
	news,
	placeAt,
	QUESTION,
	TERRAIN,
} from "./directing.ts";
import { PROJECTS } from "./morning.ts";
import { COTTAGE, GOAL, studioScope } from "./village.ts";

test("MC51 J76 J77 the owner changes the goal of one cottage from the screen, takes a question to terrain, and reads the next day what it led to", async () => {
	await using clean = new AsyncDisposableStack();
	const studio = await directedStudio(clean);
	const { goOn, host, houses, made, placeId, tell } = studio;
	const { page } = await chromeRoom(clean, host, PROJECTS.fieldnotes.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	const at = new URL(`/needs-you?brief=${studioScope}&place=${placeId}`, page.url()).href;
	await page.goto(at, { waitUntil: "domcontentloaded" });
	const place = page.getByRole("article", { name: "The healer’s cottage" });
	const focused = () =>
		page.evaluate(() => {
			const now = document.activeElement;
			return now?.getAttribute("aria-label") ?? now?.textContent ?? "";
		});
	const nowOn = (name: string) =>
		until(async () => ((await focused()) === name ? true : undefined), 20_000);

	await page.waitForFunction(() => {
		const change = document.querySelector<HTMLButtonElement>('button[data-brief-id="direct"]');
		if (!change) return false;
		change.focus();
		return true;
	});
	await page.evaluate(
		() =>
			new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
	);
	expect(await focused()).toBe("Change the goal");
	await page.keyboard.press("Enter");
	await nowOn("Goal");
	const goal = place.getByRole("textbox", { name: "Goal" });
	expect(await goal.inputValue()).toBe(GOAL);
	const tellThem = place.getByRole("button", { name: "Tell the orchestrator" });
	expect(await tellThem.isDisabled()).toBe(true);
	await goal.fill(NEW_GOAL);
	await page.keyboard.press("Tab");
	await page.keyboard.type("The same walk from the gate.");

	await studio.ask("finance", "budget", "Can Finance move tonight?", ["Yes", "No"]);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.getByRole("button", { name: "Can Finance move tonight?" }).waitFor();
	await host.crash();
	await host.restart();
	await page.goto(at);
	await goal.waitFor({ timeout: 60_000 });
	expect(await goal.inputValue()).toBe(NEW_GOAL);
	expect(
		await place.getByRole("textbox", { name: "What would show you it worked?" }).inputValue(),
	).toBe("The same walk from the gate.");
	expect((await placeAt(host, placeId)).directions).toHaveLength(0);
	await tellThem.click();
	await place.getByText("The orchestrator has this and will say if it works.").waitFor();
	await place.getByText(GOAL).waitFor();

	await place.getByRole("button", { name: "Ask another team" }).click();
	await nowOn("Question");
	expect(
		await place.getByRole("combobox", { name: "Team" }).locator("option").allTextContents(),
	).toEqual([TERRAIN]);
	await page.keyboard.type(QUESTION);
	await place
		.getByRole("combobox", { name: "Answer by" })
		.selectOption({ label: "Answer by tomorrow" });
	await place.getByRole("button", { name: "Ask", exact: true }).click();
	await place.getByText(`${TERRAIN} will answer you and this team by`).waitFor();

	await goOn();
	await place.getByText(`The team took on your change: ${NEW_GOAL}`).waitFor({ timeout: 60_000 });
	await place.getByText(ANSWER).waitFor({ timeout: 60_000 });
	await place.getByText("The team that needs it has it.").waitFor({ timeout: 60_000 });
	await place.getByText(GOAL).waitFor({ state: "detached" });
	expect(await messagesTo(host, houses, "The owner changed what")).toHaveLength(1);

	const before = (await news(host)).find(({ text }) => text.startsWith("The cottage still looks"));
	await tell("The next walk", {
		place: COTTAGE,
		detail: {
			news: [
				{
					kind: "learned",
					text: "The window now shows from the gate, but no run took it for a healer’s house.",
					detail: "The light was seen as an inn.",
					corrects: before?.developmentId.split("/").at(-1),
					measure: { now: 0, of: 5, label: "knew the cottage", who: "agents" },
					show: { digest: made.files["walk.html"], label: "At the gate", kind: "walk", at: 3 },
					sources: [made.files["runs.json"], `mission:${made.missions["Walk the village"]}`],
				},
			],
		},
	});
	await page.goto(new URL(`/needs-you?brief=${studioScope}`, page.url()).href);
	const brief = page.getByRole("article", { name: "What changed" });
	const walked = brief.getByRole("article").filter({ hasText: "but no run took it" });
	await walked.waitFor({ timeout: 60_000 });
	await walked.getByText("Before:").waitFor();
	await brief.getByText(`The team took on your change: ${NEW_GOAL}`).waitFor();
	await walked.getByRole("button", { name: "Watch At the gate" }).click();
	await page.frameLocator('iframe[data-slot="review-frame"]').getByText("3 s, 56 m away").waitFor();
	await page.keyboard.press("Escape");
	await nowOn("Watch At the gate");
}, 300_000);
