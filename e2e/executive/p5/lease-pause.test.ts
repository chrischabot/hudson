import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { installFront } from "../driver/mission.ts";

const setVisible = (page: Page, visible: boolean) =>
	page.evaluate(
		(state) => {
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
			Object.defineProperty(document, "hidden", {
				configurable: true,
				get: () => state === "hidden",
			});
			document.dispatchEvent(new Event("visibilitychange"));
		},
		visible ? "visible" : "hidden",
	);

test("J48 a web room hidden past its lease stops following the host and catches up when it is shown again", async () => {
	await using stack = new AsyncDisposableStack();
	const { home } = await executive(stack);
	const front = await installFront(home);
	const { page } = await chromeRoom(stack, home, front);
	await home.call("thread.submit", { thread: front, text: "Before the room was hidden." });
	await page.clock.install();
	await page.reload();
	await page.getByText("Before the room was hidden.").first().waitFor();

	await setVisible(page, false);
	await page.clock.runFor(32_000);
	const polls: string[] = [];
	page.on("request", (request) => {
		if (["/room/events", "/room/live"].includes(new URL(request.url()).pathname))
			polls.push(request.url());
	});
	await home.call("thread.submit", { thread: front, text: "Sent while the room was hidden." });
	await page.clock.runFor(60_000);
	expect(polls).toEqual([]);
	expect(await page.getByText("Sent while the room was hidden.").count()).toBe(0);

	await setVisible(page, true);
	await page.getByText("Sent while the room was hidden.").first().waitFor();
	expect(polls.map((url) => new URL(url).pathname)).toEqual(
		expect.arrayContaining(["/room/events", "/room/live"]),
	);
}, 120000);
