import { expect, test } from "bun:test";
import type { Locator } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront } from "../driver/mission.ts";

const userEntries = async (
	call: (method: string, params: unknown) => Promise<unknown>,
	thread: string,
) => {
	let count = 0;
	let after = 0;
	for (;;) {
		const page = (await call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "preview",
			after,
			limit: 200,
		})) as { entries: { id: number; kind: string }[]; more: boolean };
		count += page.entries.filter((entry) => entry.kind === "user").length;
		after = Math.max(after, ...page.entries.map((entry) => entry.id));
		if (!page.more || page.entries.length === 0) return count;
	}
};

test("J45 the room loads a long thread's earlier history from the host on request and returns to the live tail", async () => {
	await using stack = new AsyncDisposableStack();
	const { home } = await executive(stack);
	const front = await installFront(home);
	const call = (method: string, params: unknown) =>
		home.call(method, params as Record<string, unknown>);
	const total = 70;
	for (let i = 1; i <= total; i++) {
		await home.call("thread.submit", { thread: front, text: `Ledger note ${i} of the move.` });
		await until(async () => ((await userEntries(call, front)) >= i ? true : undefined));
	}

	const { page } = await chromeRoom(stack, home, front);
	await page.getByText(`Ledger note ${total} of the move.`).first().waitFor();
	expect(await page.getByText("Ledger note 1 of the move.", { exact: true }).count()).toBe(0);

	const loaded = page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/query") &&
			r.request().postDataJSON().method === "thread.entries" &&
			r.ok(),
	);
	const first = page.getByText("Ledger note 1 of the move.", { exact: true });
	const press = (button: Locator) => button.click({ timeout: 1_000 }).catch(() => undefined);
	const earlier = page.getByRole("button", { name: "Load earlier messages" });
	await earlier.click();
	await loaded;
	await until(async () => {
		if ((await first.count()) > 0) return true;
		await press(earlier);
		return undefined;
	});
	expect(await page.getByText(`Ledger note ${total} of the move.`).count()).toBe(0);

	await home.call("thread.submit", { thread: front, text: "Arrived while reading history." });
	await until(async () => ((await userEntries(call, front)) > total ? true : undefined));
	const newer = page.getByRole("button", { name: "Load newer messages" });
	await until(async () => {
		if ((await newer.count()) === 0) return true;
		await press(newer);
		return undefined;
	});
	await page.getByText(`Ledger note ${total} of the move.`).first().waitFor();
	await page.getByText("Arrived while reading history.").first().waitFor();
}, 240000);
