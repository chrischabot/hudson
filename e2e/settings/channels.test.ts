import { expect, test } from "bun:test";
import { startTelegramDouble } from "../channels/driver.ts";
import { until } from "../executive/driver/host.ts";
import { openRoom, startDaemon } from "./room.ts";

test(
	"Channels settings connect a Telegram bot, show how to link it, and the owner's /start links it",
	async () => {
		await using stack = new AsyncDisposableStack();
		const telegram = startTelegramDouble();
		stack.defer(() => telegram.stop());
		const daemon = await startDaemon(stack);
		const room = await openRoom(stack, daemon);
		await room.page.route("**/room/mutate", async (route) => {
			const body = route.request().postDataJSON() as {
				method: string;
				params: { secrets?: Record<string, string> };
			};
			if (body.method !== "channel.binding.create") return route.continue();
			body.params.secrets = { ...body.params.secrets, apiBaseUrl: telegram.apiBaseUrl };
			return route.continue({ postData: JSON.stringify(body) });
		});
		await room.settings("Channels");
		const screen = room.page.locator('[data-slot="host-screen"]');
		const connect = screen.getByRole("form", { name: "Connect" });
		await connect.getByRole("textbox", { name: "Channel name" }).fill("My phone");
		await connect.getByRole("textbox", { name: "Bot token" }).fill(telegram.token);
		await connect.getByRole("button", { name: "Connect" }).click();
		await screen
			.getByRole("status")
			.filter({ hasText: "My phone connected. Link it to you to finish." })
			.waitFor();
		const channel = screen.getByRole("article", { name: "Channel My phone" });
		await channel.getByRole("heading", { name: "My phone · Telegram" }).waitFor();
		const instruction = channel.locator('[data-slot="channel-link-code"]');
		const code = /\/start (\S+)/u.exec((await instruction.textContent()) ?? "")?.[1];
		expect(code).toBeDefined();
		expect(await screen.textContent()).not.toMatch(/bnd_/u);

		telegram.sendText(4242, `/start ${code}`);
		await until(async () =>
			telegram.calls.some((c) => c.method === "sendMessage" && c.body.text === "Linked to Hudson")
				? true
				: undefined,
		);
		const [binding] = (await daemon.call("channel.bindings.list")).bindings;
		expect(binding).toMatchObject({ platform: "telegram", label: "My phone", status: "active" });

		await channel.getByRole("button", { name: "Remove My phone" }).click();
		await screen.getByRole("status").filter({ hasText: "Channel removed." }).waitFor();
		await screen.getByText("No channels connected").waitFor();
		expect((await daemon.call("channel.bindings.list")).bindings).toEqual([]);
	},
	{ timeout: 180000 },
);
