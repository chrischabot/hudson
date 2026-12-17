import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { startHost } from "../executive/driver/host.ts";
import { surfaceRoom } from "../executive/driver/surface-room.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6QVEVE0000000000000A1";

const png = (width: number, height: number) => {
	const chunk = (type: string, data: Buffer) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const rows = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) rows.set([200, 40, 40], y * (width * 3 + 1) + 1 + x * 3);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
};

async function photoThread(clean: AsyncDisposableStack) {
	const { endpoint } = startResponses(async (body) =>
		JSON.stringify(body.input ?? []).includes("Give this conversation a title")
			? JSON.stringify({ title: "Holiday photos" })
			: "Nice picture.",
	);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const init = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "init", "--no-login", "--name", "Ada"],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: host.home,
				LANG: "en_US.UTF-8",
			},
		},
	);
	expect(init.exitCode).toBe(0);
	await host.call("thread.create", {
		threadId: THREAD,
		title: "Holiday photos",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	return host;
}

test("a sent image shows as a thumbnail that opens the full picture, and its bytes need the owner's room session", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await photoThread(clean);

	const picture = png(120, 80);
	const hash = new Bun.CryptoHasher("sha256").update(picture).digest("hex");
	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	await page.getByLabel("Attach files").setInputFiles({
		name: "beach.png",
		mimeType: "image/png",
		buffer: picture,
	});
	await page
		.locator('[data-slot="attachment-chip"][data-attachment-state="done"]')
		.waitFor({ timeout: 15000 });
	await page.getByRole("textbox", { name: "Message composer" }).fill("Look at this.");
	await page.keyboard.press("Enter");
	await page.getByText("Nice picture.").first().waitFor({ timeout: 30000 });

	const log = page.locator('[data-row-kind="user"]');
	const thumbnail = log.getByRole("button", { name: "Open image beach.png" });
	const shows = async () => {
		await thumbnail.and(page.locator('[data-state="ready"]')).waitFor({ timeout: 15000 });
		return thumbnail
			.locator("img")
			.evaluate((img: HTMLImageElement) =>
				img.decode().then(() => [img.naturalWidth, img.naturalHeight]),
			);
	};
	expect(await shows()).toEqual([120, 80]);

	await thumbnail.click();
	const viewer = page.getByRole("dialog", { name: "beach.png" });
	await viewer.waitFor();
	expect(
		await viewer
			.locator("img")
			.evaluate((img: HTMLImageElement) =>
				img.decode().then(() => [img.naturalWidth, img.naturalHeight]),
			),
	).toEqual([120, 80]);
	await page.keyboard.press("Escape");
	await viewer.waitFor({ state: "detached" });
	expect(await thumbnail.evaluate((node) => node === document.activeElement)).toBe(true);
	await thumbnail.click();
	await viewer.getByRole("button", { name: "Close" }).click();
	await viewer.waitFor({ state: "detached" });

	await page.reload();
	await page.getByText("Nice picture.").first().waitFor({ timeout: 30000 });
	expect(await shows()).toEqual([120, 80]);

	const origin = new URL(page.url()).origin;
	const anonymous = await fetch(`${origin}/room/blob?hash=${hash}`);
	expect(anonymous.status).toBe(401);
	expect(await anonymous.arrayBuffer().then((bytes) => bytes.byteLength)).toBeLessThan(200);
}, 180000);

for (const surface of ["desktop", "mobile"] as const)
	test(`a picture pasted into the ${surface} room is sent and opens from its thumbnail`, async () => {
		await using clean = new AsyncDisposableStack();
		const host = await photoThread(clean);
		const { page } = await surfaceRoom(clean, host, THREAD, surface);
		const composer = page.getByRole("textbox", { name: "Message composer" });
		await composer.waitFor();
		await composer.evaluate((node, base64) => {
			const data = new DataTransfer();
			const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
			data.items.add(new File([bytes], "beach.png", { type: "image/png" }));
			node.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
			);
		}, png(120, 80).toString("base64"));
		await page
			.locator('[data-slot="attachment-chip"][data-attachment-state="done"]')
			.waitFor({ timeout: 15000 });
		await composer.fill("Look at this.");
		await page.getByRole("button", { name: "Send message" }).click();
		await page.getByText("Nice picture.").first().waitFor({ timeout: 30000 });
		const thumbnail = page.getByRole("button", { name: "Open image beach.png" });
		await thumbnail.and(page.locator('[data-state="ready"]')).waitFor({ timeout: 15000 });
		await thumbnail.click();
		const viewer = page.getByRole("dialog", { name: "beach.png" });
		await viewer.waitFor();
		expect(
			await viewer
				.locator("img")
				.evaluate((img: HTMLImageElement) =>
					img.decode().then(() => [img.naturalWidth, img.naturalHeight]),
				),
		).toEqual([120, 80]);
	}, 180000);
