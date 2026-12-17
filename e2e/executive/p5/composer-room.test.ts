import { expect, test } from "bun:test";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId } from "../driver/mission.ts";

test("The owner completes commands and hosts in the composer and sends an attachment the PM can see", async () => {
	await using clean = new AsyncDisposableStack();
	const { home, model } = await executive(clean, { scope: projectId });
	const thread = await installFront(home);
	const room = await chromeRoom(clean, home, thread);
	const { page, composer } = room;

	await composer.fill("/dis");
	const menu = page.getByRole("listbox", { name: "command completions" });
	await menu.getByRole("option", { name: /\/dispatch/ }).waitFor();
	await composer.press("Enter");
	expect(await composer.inputValue()).toBe("/dispatch ");
	await composer.pressSequentially("@");
	const hosts = page.getByRole("listbox", { name: "mention completions" });
	await hosts.getByRole("option").first().waitFor();
	await composer.press("Escape");
	await hosts.waitFor({ state: "detached" });

	const notes = "Packing list: kitchen last, plants first.\n".repeat(2000);
	const hash = new Bun.CryptoHasher("sha256").update(notes).digest("hex");
	await page.getByLabel("Attach files").setInputFiles({
		name: "packing.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(notes),
	});
	const chip = page.locator('[data-slot="attachment-chip"]');
	await chip.and(page.locator('[data-attachment-state="done"]')).waitFor({ timeout: 15000 });
	expect(await chip.getAttribute("data-attachment-id")).toBe(hash);

	await composer.fill("Use the attached packing list.");
	await page.getByRole("button", { name: "Send message" }).click();
	const request = await until(async () =>
		model.requests.find((r) => r.includes("Use the attached packing list.")),
	);
	expect(request).toContain(
		`[Attachment \\"packing.txt\\": text/plain, ${Buffer.byteLength(notes)} bytes, sha256 ${hash}]`,
	);
	await chip.waitFor({ state: "detached" });
}, 60000);
