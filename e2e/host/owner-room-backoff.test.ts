import { expect, test } from "bun:test";
import { openRoom, startDaemon } from "../settings/room.ts";

test("an owner room whose server goes away backs off exponentially and reconnects when it returns", async () => {
	await using stack = new AsyncDisposableStack();
	const daemon = await startDaemon(stack);
	const room = await openRoom(stack, daemon);
	await room.page.clock.install();
	await room.page.reload();
	await room.page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === "/room/events");
	let clock = 0;
	const polls: number[] = [];
	const requests: string[] = [];
	room.page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (!path.startsWith("/room/")) return;
		requests.push(path);
		if (path === "/room/events") polls.push(clock);
	});
	room.stop();
	for (; clock < 16_000; clock += 100) {
		await room.page.clock.runFor(100);
		await room.page.evaluate(() => fetch("/unreachable").catch(() => undefined));
	}
	const inWindow = polls.filter((at) => at > 0);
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
	await room.page.clock.runFor(40_000);
	await recovered;
}, 90_000);
