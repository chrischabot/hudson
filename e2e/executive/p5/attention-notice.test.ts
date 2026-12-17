import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, profileId } from "../driver/mission.ts";
import { surfaceRoom } from "../driver/surface-room.ts";

const errandId = "thr_01J9MANT000000000000000047";
const pushed = (request: Record<string, unknown>) =>
	(request.input as { call_id?: string; output?: string }[]).some(
		(item) => item.call_id === "push-47" && typeof item.output === "string",
	);
const toast = (page: Page) =>
	page.locator("[data-hudson-toast]").filter({ hasText: "Release branch needs you" });

test("J47 an approval the host raises on another thread reaches the web room as a toast and the desktop shell as a native notification, and both withdraw once it is answered", async () => {
	await using stack = new AsyncDisposableStack();
	const { home } = await executive(stack, {
		script: (request) => {
			if (!JSON.stringify(request.input).includes("Force push the release branch."))
				return "Noted.";
			if (pushed(request)) return "The push finished.";
			return [
				{
					name: "exec_command",
					id: "push-47",
					args: { cmd: "git push --force origin release; true", yield_time_ms: 30000 },
				},
			];
		},
	});
	const front = await installFront(home);
	await home.call("thread.create", {
		threadId: errandId,
		title: "Release branch",
		inferenceProfileId: profileId,
	});
	await home.call("access.set", { threadId: errandId, setting: { level: "full" } });
	const web = (await chromeRoom(stack, home, front)).page;
	const desktop = await surfaceRoom(stack, home, front, "desktop");
	const electron = desktop.electron();
	if (electron === undefined) throw new Error("The desktop shell did not start.");
	await electron.evaluate(({ Notification }) => {
		const shown: { title: string; body: string }[] = [];
		(globalThis as { shownNotices?: typeof shown }).shownNotices = shown;
		Notification.prototype.show = function (this: InstanceType<typeof Notification>) {
			shown.push({ title: this.title, body: this.body });
		};
	});
	for (const page of [web, desktop.page])
		await page
			.locator(`[data-slot="directory-row"][data-thread-id="${errandId}"]`)
			.getByText("Release branch")
			.waitFor();

	await home.call("thread.submit", { thread: errandId, text: "Force push the release branch." });
	const held = await until(async () => {
		const { interactions } = (await home.call("interaction.list", { threadId: errandId })) as {
			interactions: { id: string; status: string }[];
		};
		return interactions.find((interaction) => interaction.status === "open");
	}, 30000);

	for (const page of [web, desktop.page]) {
		await toast(page).waitFor();
		expect(await toast(page).textContent()).toContain("1 approval waiting for you.");
	}
	const native = await until(async () => {
		const shown = await electron.evaluate(
			() => (globalThis as { shownNotices?: { title: string; body: string }[] }).shownNotices,
		);
		return shown?.length ? shown : undefined;
	});
	expect(native).toEqual([
		{ title: "Release branch needs you", body: "1 approval waiting for you." },
	]);

	await home.call("interaction.answer", {
		threadId: errandId,
		interactionId: held.id,
		revision: 1,
		resolution: { kind: "approval", decision: "allow_once" },
	});
	for (const page of [web, desktop.page])
		await until(async () => ((await toast(page).count()) === 0 ? true : undefined), 30000);
}, 180000);
