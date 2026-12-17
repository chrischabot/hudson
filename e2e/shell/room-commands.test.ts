import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { openRoom, startDaemon } from "../settings/room.ts";

test(
	"Keyboard commands in the owner room pin the open thread on the host and flip the sidebar order",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		const pinned = async () =>
			(await daemon.call("thread.get", { threadId: daemon.threadId })).thread.pinned as number;
		expect(await pinned()).toBe(0);

		await page.locator('[data-slot="hudson-main"]').click();
		await page.keyboard.press("ControlOrMeta+Alt+KeyP");
		await until(async () => ((await pinned()) === 1 ? true : undefined), 30000);
		await page.keyboard.press("ControlOrMeta+Alt+KeyP");
		await until(async () => ((await pinned()) === 0 ? true : undefined), 30000);

		const list = page.locator('[data-slot="directory-list"]').first();
		const before = await list.getAttribute("data-order");
		await page.keyboard.press("ControlOrMeta+Alt+KeyU");
		await until(async () =>
			(await list.getAttribute("data-order")) !== before ? true : undefined,
		);
		expect(await list.getAttribute("data-order")).toBe(before === "activity" ? "host" : "activity");
	},
	{ timeout: 180000 },
);
