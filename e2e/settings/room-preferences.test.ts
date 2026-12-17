import { expect, test } from "bun:test";
import type { Page, Route } from "playwright";
import { executive } from "../executive/driver/executive.ts";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { installFront, profileId } from "../executive/driver/mission.ts";
import { openRoom, startDaemon } from "./room.ts";

const errandId = "thr_01J9MANT000000000000000057";
const account = `acct_${"n".repeat(26)}`;

const deviceScreen = async (page: Page, title: string) => {
	if (!(await page.locator('[data-slot="settings-screen"]').isVisible()))
		await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: title, exact: true })
		.click();
};

test(
	"Appearance and General settings saved in the owner room survive a reload of the room",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		const roomUrl = page.url();
		await deviceScreen(page, "Appearance");
		await page.getByRole("button", { name: "Dark", exact: true }).click();
		const size = page.getByRole("group", { name: "Conversation text size" });
		await size.getByRole("button", { name: "115%" }).click();
		await page.locator('[data-settings-save="appearance"]').click();
		await page
			.locator('[data-slot="settings-save-receipt"]')
			.getByText("Saved", { exact: true })
			.waitFor();
		await deviceScreen(page, "General");
		await page.getByRole("button", { name: "Queue after the current run" }).click();
		await page.locator('[data-settings-save="general"]').click();
		await page
			.locator('[data-slot="settings-save-receipt"]')
			.getByText("Saved", { exact: true })
			.waitFor();

		await page.goto(roomUrl, { waitUntil: "domcontentloaded" });
		await page.locator('[data-hydrated="true"]').waitFor();
		await page.locator('[data-slot="hudson-app-shell"][data-theme="dark"]').waitFor();
		await deviceScreen(page, "Appearance");
		expect(
			await page
				.getByRole("group", { name: "Conversation text size" })
				.getByRole("button", { name: "115%" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await deviceScreen(page, "General");
		expect(
			await page
				.getByRole("button", { name: "Queue after the current run" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	},
	{ timeout: 180000 },
);

test(
	"A snooze the host refuses says so and leaves the request in place; otherwise the room records the snooze on the host and keeps the item hidden after a reload",
	async () => {
		await using stack = new AsyncDisposableStack();
		const { home } = await executive(stack, {
			scope: account,
			script: (request) =>
				JSON.stringify(request.input).includes("Force push the release branch.")
					? [
							{
								name: "exec_command",
								id: "push-57",
								args: { cmd: "git push --force origin release; true", yield_time_ms: 30000 },
							},
						]
					: "Noted.",
		});
		const front = await installFront(home, account);
		await home.call("thread.create", {
			threadId: errandId,
			title: "Release branch",
			inferenceProfileId: profileId,
		});
		await home.call("access.set", { threadId: errandId, setting: { level: "full" } });
		const { page } = await chromeRoom(stack, home, front);
		const roomUrl = page.url();
		await home.call("thread.submit", { thread: errandId, text: "Force push the release branch." });
		const held = await until(async () => {
			const { interactions } = (await home.call("interaction.list", { threadId: errandId })) as {
				interactions: { id: string; status: string }[];
			};
			return interactions.find((interaction) => interaction.status === "open");
		}, 30000);

		const main = page.getByRole("main");
		const request = main.locator('[data-slot="inbox-subject"]');
		const openInbox = () => page.getByRole("button", { name: /^Inbox/u }).click();
		await openInbox();
		await request.click();
		const snoozeInOneHour = async () => {
			await main.locator('[data-slot="inbox-dock"]').hover();
			await main.getByRole("button", { name: "Snooze" }).click();
			await main.getByRole("button", { name: "In an hour" }).click();
		};
		const staleSnooze = async (route: Route) => {
			const body = route.request().postDataJSON();
			if (body.params.mark === "snooze") body.params.until = 1;
			await route.continue({ postData: JSON.stringify(body) });
		};
		await page.route("**/room/mutate", staleSnooze);
		await snoozeInOneHour();
		await main.getByText("That didn’t go through. Nothing was changed.").waitFor();
		const stored = async () =>
			(
				(await home.call("inbox.get", { itemId: held.id })) as {
					item: { snoozedUntil: number | null };
				}
			).item.snoozedUntil;
		expect(await stored()).toBeNull();
		await page.unroute("**/room/mutate", staleSnooze);

		await main.getByRole("button", { name: "Snooze" }).click();
		await snoozeInOneHour();
		await main.getByText(/^1 request comes back/u).waitFor();
		expect(await stored()).toBeGreaterThan(Date.now() + 50 * 60_000);

		await page.goto(roomUrl, { waitUntil: "domcontentloaded" });
		await page.locator('[data-hydrated="true"]').waitFor();
		await openInbox();
		await main.getByText(/^1 request comes back/u).waitFor();
		expect(await request.count()).toBe(0);
		const { interactions } = (await home.call("interaction.list", { threadId: errandId })) as {
			interactions: { id: string; status: string }[];
		};
		expect(interactions.find((interaction) => interaction.id === held.id)?.status).toBe("open");
	},
	{ timeout: 180000 },
);
