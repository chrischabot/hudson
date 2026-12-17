import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { PERSONAL, PROFILE, PROJECTS, startMorning } from "./morning.ts";

const LINES = 10_000;
const PART = 25;

const encoder = new TextEncoder();
const frame = (event: Record<string, unknown>) =>
	encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
const lines = (from: number, count: number) =>
	Array.from({ length: count }, (_, i) => `Line ${from + i} of the log.\n\n`).join("");

const longAnswer = (model: unknown) => {
	const response = { id: "resp_long", model };
	return new Response(
		new ReadableStream({
			async start(controller) {
				controller.enqueue(frame({ type: "response.created", response }));
				for (let line = 1; line <= LINES; line += PART) {
					controller.enqueue(
						frame({
							type: "response.output_text.delta",
							output_index: 0,
							delta: lines(line, PART),
						}),
					);
					await Bun.sleep(35);
				}
				const text = lines(1, LINES);
				controller.enqueue(
					frame({
						type: "response.completed",
						response: {
							...response,
							output: [{ type: "message", content: [{ type: "output_text", text }] }],
							usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 },
						},
					}),
				);
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

test("MC05 MC09 J40 A46 the way back works at once while an answer of ten thousand lines is written, and its beginning and its end can both be read", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, (request) =>
		JSON.stringify(request.input).includes("And the time?") ? "Noted." : longAnswer(request.model),
	);
	const { host } = morning;
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Phone preview",
		inferenceProfileId: PROFILE,
	});
	await host.call("thread.submit", { thread: PERSONAL, text: "Show me the log" });
	await morning.ask("finance", "quiet", "Can we move Finance today?", ["Wait", "Move"], {
		card: { title: "Finance quiet day" },
	});
	const { page } = await chromeRoom(clean, host, PROJECTS.fieldnotes.manager);
	await page.setViewportSize({ width: 1440, height: 900 });
	const itemId = `decision:${PROJECTS.finance.id}/quiet`;
	const chat = new URL(`/t/${PERSONAL}`, page.url());
	chat.searchParams.set("from", `item~needs_you~${itemId}`);
	chat.searchParams.set("item", itemId);
	await page.goto(chat.href);
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await page.getByText("Running", { exact: true }).waitFor();
	await Bun.sleep(1_500);
	await composer.fill("And the time?");
	const back = page
		.getByRole("navigation", { name: "Back to Inbox" })
		.getByRole("button", { name: "Inbox" });
	const pressed = performance.now();
	await back.click();
	await page.getByRole("heading", { name: "Finance quiet day", level: 1 }).waitFor();
	const took = performance.now() - pressed;
	console.log("back after", Math.round(took));

	await page.goto(chat.href);
	await page.getByText(`Line ${LINES} of the log.`, { exact: true }).waitFor({ timeout: 90_000 });
	expect(await composer.inputValue()).toBe("And the time?");
	const first = page.getByText("Line 1 of the log.", { exact: true });
	for (let step = 0; step < 400 && !(await first.isVisible().catch(() => false)); step += 1) {
		await page.mouse.move(800, 400);
		await page.mouse.wheel(0, -20_000);
		await Bun.sleep(40);
	}
	expect(await first.isVisible()).toBe(true);
	expect(await page.getByText(/^\[[\d,]+ lines in the middle/u).count()).toBeLessThanOrEqual(1);
	await composer.press("Enter");
	await page.getByText("Noted.", { exact: true }).waitFor();
	expect(took).toBeLessThan(1_000);
}, 200_000);
