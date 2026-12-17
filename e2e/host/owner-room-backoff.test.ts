import { expect, test } from "bun:test";
import { openRoom, startDaemon } from "../settings/room.ts";

test("an owner room whose server goes away backs off exponentially and reconnects when it returns", async () => {
	await using stack = new AsyncDisposableStack();
	const daemon = await startDaemon(stack);
	const room = await openRoom(stack, daemon);
	const polls: number[] = [];
	const requests: string[] = [];
	room.page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (!path.startsWith("/room/")) return;
		requests.push(path);
		if (path === "/room/events") polls.push(performance.now());
	});
	room.stop();
	const stoppedAt = performance.now();
	await Bun.sleep(16_000);
	const inWindow = polls.filter((at) => at > stoppedAt);
	expect(inWindow.length).toBeGreaterThanOrEqual(3);
	expect(inWindow.length).toBeLessThanOrEqual(7);
	expect(requests.length).toBeLessThanOrEqual(20);
	const gaps = inWindow.slice(1).map((at, i) => at - (inWindow[i] as number));
	expect(gaps.at(-1) as number).toBeGreaterThan(2 * (gaps[0] as number));
	const recovered = room.page.waitForResponse(
		(response) => response.ok() && new URL(response.url()).pathname === "/room/events",
		{ timeout: 40_000 },
	);
	await room.restart();
	await recovered;
}, 90_000);
