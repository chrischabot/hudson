import { expect, test } from "bun:test";
import type { Sitting } from "@hudson/protocol/ssp/studio";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { type Turn, tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { firstBrief, GOAL, openStudio, STUDIO_NAMES, studio, studioScope } from "./village.ts";

const SKETCH =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 900"><title>A sagging roofline</title><rect width="1440" height="900" fill="#f4f1ea"/><path d="M420 470q150-190 310-120t290 120" fill="none" stroke="#4a4438" stroke-width="14"/></svg>';

const companion = ({ output, text }: Turn) => {
	if (text.includes("Show me the roof") && output("draw") === undefined)
		return tool("board_edit", "draw", { sketch: SKETCH, label: "A sagging roofline" });
	return "The roof is what people see first. I drew what I mean.";
};

test("MC51 J74 J75 the owner sits down with the designer, draws, points at a detail by name, is interrupted, and comes back to the same board and the same place", async () => {
	await using clean = new AsyncDisposableStack();
	let told: Record<string, unknown> = {};
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) =>
				role === "manager" && turn.text.includes("Describe it") && !turn.output("tell")
					? tool("brief_update", "tell", told)
					: undefined,
			companion,
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const { cottage } = firstBrief(await openStudio(morning));
	told = { ...cottage, detail: JSON.stringify(cottage.detail) };
	await host.call("thread.submit", { thread: PROJECTS.fieldnotes.manager, text: "Describe it" });
	const placeId = await until(async () => {
		const { developments } = (await host.call("inbox.recap", {
			scope: studioScope,
		})) as unknown as {
			readonly developments: readonly { readonly place: { readonly placeId: string } | null }[];
		};
		return developments[0]?.place?.placeId;
	}, 60_000);
	const { composer, page, send } = await chromeRoom(clean, host, PROJECTS.fieldnotes.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	await page.goto(new URL(`/needs-you?brief=${studioScope}&place=${placeId}`, page.url()).href);
	const place = page.getByRole("article", { name: "The healer’s cottage" });
	await place.getByRole("button", { name: "Talk it through with Mira" }).click();
	await page.waitForURL((url) => url.pathname.startsWith("/t/"));
	const threadId = new URL(page.url()).pathname.split("/")[2] ?? "";
	const board = page.getByRole("complementary", { name: "Board for The healer’s cottage" });
	await board.getByText("You and Mira. Nothing here changes the work.").waitFor();
	const sitting = async () =>
		((await host.call("studio.board", { threadId })) as unknown as { readonly sitting: Sitting })
			.sitting;

	await board.getByRole("button", { name: "From the road" }).click();
	const tile = board.getByRole("listitem").filter({ hasText: "Running version" });
	await tile.locator("iframe").waitFor();
	await board.getByRole("button", { name: "Draw" }).click();
	const ink = tile.locator('[data-slot="board-ink"][data-tool="draw"]');
	const box = await ink.boundingBox();
	if (!box) throw new Error("There is nothing to draw on.");
	const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
	await page.mouse.move(...at(0.4, 0.52));
	await page.mouse.down();
	await page.mouse.move(...at(0.5, 0.4), { steps: 6 });
	await page.mouse.move(...at(0.61, 0.52), { steps: 6 });
	await page.mouse.up();
	await tile.getByText("Your line").waitFor();

	await tile.getByRole("button", { name: "Add a note to From the road" }).focus();
	await page.keyboard.press("Enter");
	await tile.getByRole("textbox", { name: "Your note" }).waitFor();
	await until(async () =>
		(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Your note"
			? true
			: undefined,
	);
	await page.keyboard.type("Who is having breakfast?");
	const where = tile.getByRole("combobox", { name: "Where" });
	await where.waitFor();
	await where.selectOption({ label: "Lit window" });
	await tile.getByRole("textbox", { name: "Your note" }).press("Tab");
	await tile.getByRole("button", { name: "Add", exact: true }).click();
	await tile.getByText("Lit window:").waitFor();
	const note = (await sitting()).marks.find(({ body }) => body.kind === "note");
	expect(note?.body).toMatchObject({ detail: "Lit window", text: "Who is having breakfast?" });

	await send("Show me the roof you mean.");
	await board.getByText("A sagging roofline").first().waitFor();
	await page.getByText("I drew what I mean.").first().waitFor();
	expect(await everyWay(page, "board", '[data-slot="studio-board"]')).toEqual([]);
	await board.getByRole("button", { name: "Undo" }).click();
	await tile.getByText("Lit window:").waitFor({ state: "detached" });
	expect(await board.getByText("A sagging roofline").count()).toBeGreaterThan(0);
	await board.getByRole("button", { name: "Redo" }).click();
	await tile.getByText("Lit window:").waitFor();

	await composer.fill("What if every house");
	await morning.ask("finance", "budget", "Can Finance move tonight?", ["Yes", "No"]);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.getByRole("button", { name: "Can Finance move tonight?" }).waitFor();
	expect(await page.getByRole("button", { name: /with Mira/u }).count()).toBeLessThanOrEqual(1);
	await host.crash();
	await host.restart();
	await page.goBack();
	await board.getByText("Lit window:").waitFor({ timeout: 60_000 });
	await tile.getByText("Your line").waitFor();
	expect(await composer.inputValue()).toBe("What if every house");
	expect((await sitting()).marks).toHaveLength(4);

	await board.getByRole("button", { name: "Back to The healer’s cottage" }).click();
	await place.getByText(GOAL).waitFor();
	expect((await sitting()).goal).toBe(GOAL);
}, 240_000);
