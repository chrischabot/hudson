import { expect, test } from "bun:test";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront } from "../driver/mission.ts";

const departureSlots = async (context: import("playwright").BrowserContext) =>
	(await context.storageState()).origins.flatMap((origin) =>
		origin.localStorage.filter((item) => item.name.startsWith("hudson:departure:v1:")),
	);

test("J46 a draft typed just before the room window closes is staged on departure, restored on reopen and sent to the host once", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, entries } = await executive(stack);
	const front = await installFront(home);
	const { page } = await chromeRoom(stack, home, front);
	const reopenAt = page.url();
	const context = page.context();
	const draft = "Book the movers for the second Saturday.";

	await page.getByRole("textbox", { name: "Message composer" }).fill(draft);
	await page.close({ runBeforeUnload: true });
	const staged = await departureSlots(context);
	expect(staged.length).toBe(1);
	expect(staged[0]?.value).toContain(draft);

	const reopened = await context.newPage();
	await reopened.goto(reopenAt, { waitUntil: "domcontentloaded" });
	const composer = reopened.getByRole("textbox", { name: "Message composer" });
	await until(async () => ((await composer.inputValue()) === draft ? true : undefined));
	expect(await departureSlots(context)).toEqual([]);

	await reopened.getByRole("button", { name: "Send message" }).click();
	const sent = async () =>
		(
			(await entries(front)) as { entries: { kind: string; payload?: { text?: string } }[] }
		).entries.filter((entry) => entry.kind === "user" && entry.payload?.text === draft).length;
	await until(async () => ((await sent()) === 1 ? true : undefined));

	await until(async () => ((await composer.inputValue()) === "" ? true : undefined));
	await reopened.reload({ waitUntil: "domcontentloaded" });
	await reopened.getByText(draft).first().waitFor();
	expect(await reopened.getByRole("textbox", { name: "Message composer" }).inputValue()).toBe("");
	expect(await sent()).toBe(1);
}, 120000);
